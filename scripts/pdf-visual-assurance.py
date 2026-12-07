#!/usr/bin/env python3
import hashlib, json, os, subprocess, sys
from pathlib import Path
from PIL import Image, ImageChops, ImageStat

ROOT=Path(__file__).resolve().parents[1]
SRC=ROOT/"artifacts"/"deep-system-assurance"/"sample-multipage-letter.pdf"
OUT=ROOT/"artifacts"/"humanlike-assurance"/"pdf-visual"
OUT.mkdir(parents=True,exist_ok=True)

results=[]
def check(name,fn):
    try:
        detail=fn()
        results.append({"name":name,"ok":True,"detail":str(detail or "")})
        print("PASS",name,"—",detail or "")
    except Exception as e:
        results.append({"name":name,"ok":False,"detail":str(e)})
        print("FAIL",name,"—",e)

if not SRC.exists():
    raise SystemExit(f"Missing source PDF: {SRC}. Run deep-system-assurance.js first.")

prefix=OUT/"page"
subprocess.run(["pdftoppm","-png","-r","120",str(SRC),str(prefix)],check=True,stdout=subprocess.DEVNULL)
pages=sorted(OUT.glob("page-*.png"))
if not pages:
    raise SystemExit("pdftoppm produced no page images")

images=[Image.open(p).convert("RGB") for p in pages]

def sha(img):
    return hashlib.sha256(img.tobytes()).hexdigest()

def white_fraction(img):
    px=img.resize((max(1,img.width//8),max(1,img.height//8)))
    vals=list(px.getdata())
    white=sum(1 for r,g,b in vals if r>248 and g>248 and b>248)
    return white/len(vals)

def rms(a,b):
    diff=ImageChops.difference(a,b)
    stat=ImageStat.Stat(diff)
    return (sum(v*v for v in stat.rms)/len(stat.rms))**0.5

check("Multipage raster count",lambda: (
    (_ for _ in ()).throw(Exception(f"expected >=3 pages, got {len(images)}"))
    if len(images)<3 else f"{len(images)} rendered pages"
))

def uniform_geometry():
    dims={(im.width,im.height) for im in images}
    if len(dims)!=1:
        raise Exception(f"inconsistent page sizes: {dims}")
    w,h=next(iter(dims))
    if w<800 or h<1100:
        raise Exception(f"unexpected raster geometry {w}x{h}")
    return f"uniform {w}x{h}"
check("All pages have stable A4-like geometry",uniform_geometry)

def no_blank_pages():
    vals=[white_fraction(im) for im in images]
    if any(v>0.995 for v in vals):
        raise Exception(f"near-blank page detected: {vals}")
    return "white fractions "+", ".join(f"{v:.3f}" for v in vals)
check("No blank/near-blank PDF pages",no_blank_pages)

def header_stability():
    crops=[]
    for im in images:
        # Top 100 PDF points equivalent at 120dpi ~= 167 px.
        crops.append(im.crop((0,0,im.width,min(160,im.height))))
    baseline=crops[0]
    diffs=[rms(baseline,c) for c in crops[1:]]
    # Same official page-background/header should be visually near-identical before body starts.
    if any(d>2.0 for d in diffs):
        raise Exception(f"header region drift RMS {diffs}")
    for i,c in enumerate(crops,1):
        c.save(OUT/f"header-page-{i}.png")
    return "header RMS vs page 1: "+", ".join(f"{d:.3f}" for d in diffs)
check("Visible letterhead/header is stable on every page",header_stability)

def top_not_blank():
    fractions=[]
    for im in images:
        crop=im.crop((0,0,im.width,min(160,im.height)))
        fractions.append(white_fraction(crop))
    if any(v>0.999 for v in fractions):
        raise Exception(f"letterhead/header appears blank on page(s): {fractions}")
    return "header white fractions "+", ".join(f"{v:.3f}" for v in fractions)
check("Letterhead/header visibly renders on every page",top_not_blank)

def content_margins():
    # Verify page edges are not dominated by body text: left/right 18px strips should be mostly light.
    vals=[]
    for im in images:
        edge=Image.new("RGB",(36,im.height))
        edge.paste(im.crop((0,0,18,im.height)),(0,0))
        edge.paste(im.crop((im.width-18,0,im.width,im.height)),(18,0))
        vals.append(white_fraction(edge))
    if any(v<0.70 for v in vals):
        raise Exception(f"possible clipping/overflow at page edge: {vals}")
    return "edge lightness "+", ".join(f"{v:.3f}" for v in vals)
check("No obvious horizontal body clipping at page edges",content_margins)

summary={
    "generated_at":__import__("datetime").datetime.now(__import__("datetime").timezone.utc).isoformat(),
    "source_pdf":str(SRC.relative_to(ROOT)),
    "pages":len(images),
    "passed":sum(1 for r in results if r["ok"]),
    "failed":sum(1 for r in results if not r["ok"]),
    "checks":results
}
(OUT.parent/"pdf-visual-assurance.json").write_text(json.dumps(summary,indent=2))
md=[
    "# Justine PDF Visual Assurance","",
    f"**Result:** {'PASS' if summary['failed']==0 else 'FAIL'} — {summary['passed']}/{len(results)} raster checks passed","",
    "| Status | Check | Evidence |","|---|---|---|",
]
for r in results:
    md.append(f"| {'PASS' if r['ok'] else 'FAIL'} | {r['name']} | {r['detail'].replace('|','/')} |")
(OUT.parent/"pdf-visual-assurance.md").write_text("\n".join(md))

print(f"PDF VISUAL SUMMARY: {summary['passed']}/{len(results)} passed; {summary['failed']} failed")
if summary["failed"]:
    sys.exit(1)
