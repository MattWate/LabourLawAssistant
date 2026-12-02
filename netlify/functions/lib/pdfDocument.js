const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const PDFDocument = require('pdfkit');
const PizZip = require('pizzip');
const { TEMPLATE_NAME } = require('./letterDocument');
const { blocksForApprovedDraft } = require('./letterStructure');

const EMU_PER_POINT = 12700;
let cachedLetterhead = null;

function safe(value, fallback = '') {
  return String(value ?? fallback).trim();
}

function safeFilename(value = '') {
  return safe(value, 'Client')
    .normalize('NFKD')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60) || 'Client';
}

function formatDate(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  return new Intl.DateTimeFormat('en-ZA', {
    day: '2-digit',
    month: 'long',
    year: 'numeric'
  }).format(date);
}

function resolveQuicksand(weight) {
  const filename = `quicksand-latin-${weight}-normal.woff`;
  const candidates = [
    path.join(process.cwd(), 'node_modules', '@fontsource', 'quicksand', 'files', filename),
    path.join('/var/task', 'node_modules', '@fontsource', 'quicksand', 'files', filename)
  ];
  const found = candidates.find(candidate => fs.existsSync(candidate));
  if (!found) throw new Error(`Quicksand ${weight} font file is missing from the deployed bundle`);
  return found;
}

function resolveTemplatePath() {
  const candidates = [
    path.join(process.cwd(), 'assets', 'templates', TEMPLATE_NAME),
    path.join(__dirname, '..', '..', '..', 'assets', 'templates', TEMPLATE_NAME),
    path.join('/var/task', 'assets', 'templates', TEMPLATE_NAME)
  ];
  const found = candidates.find(candidate => fs.existsSync(candidate));
  if (!found) throw new Error(`Official VRS letter template not found: ${TEMPLATE_NAME}`);
  return found;
}

function emuToPoints(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n / EMU_PER_POINT : null;
}

function extractPositionOffset(xml = '', axis = 'H') {
  const re = new RegExp(`<wp:position${axis}\\b[\\s\\S]*?<wp:posOffset>(-?\\d+)<\\/wp:posOffset>[\\s\\S]*?<\\/wp:position${axis}>`, 'i');
  const match = String(xml).match(re);
  return match ? emuToPoints(match[1]) : null;
}

function extractExtent(xml = '') {
  const tag = String(xml).match(/<(?:wp:extent|a:ext)\b[^>]*>/i)?.[0] || '';
  const cx = tag.match(/\bcx="(\d+)"/i)?.[1];
  const cy = tag.match(/\bcy="(\d+)"/i)?.[1];
  return {
    width: cx ? emuToPoints(cx) : null,
    height: cy ? emuToPoints(cy) : null
  };
}

function pngDimensions(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 24) return null;
  if (buffer.subarray(1, 4).toString('ascii') !== 'PNG') return null;
  return {
    widthPx: buffer.readUInt32BE(16),
    heightPx: buffer.readUInt32BE(20)
  };
}

function loadOfficialLetterhead() {
  if (cachedLetterhead) return cachedLetterhead;

  const templatePath = resolveTemplatePath();
  const zip = new PizZip(fs.readFileSync(templatePath, 'binary'));
  const headerFile = zip.file('word/header1.xml');
  const relsFile = zip.file('word/_rels/header1.xml.rels');
  if (!headerFile || !relsFile) {
    throw new Error('Official VRS template is missing its expected Word header relationship');
  }

  const headerXml = headerFile.asText();
  const relsXml = relsFile.asText();
  const target = relsXml.match(/Target="([^"]*media\/[^"]+\.(?:png|jpe?g))"/i)?.[1];
  if (!target) throw new Error('Official VRS template header does not contain a letterhead image');

  const imagePath = path.posix.normalize(path.posix.join('word', target));
  const imageFile = zip.file(imagePath);
  if (!imageFile) throw new Error(`Official VRS letterhead image is missing from template: ${imagePath}`);

  const image = imageFile.asNodeBuffer();
  const extent = extractExtent(headerXml);
  const px = pngDimensions(image);

  let width = extent.width;
  let height = extent.height;
  if ((!width || !height) && px) {
    width = px.widthPx * 0.75;
    height = px.heightPx * 0.75;
  }
  if (!width || !height) {
    throw new Error('Could not determine official VRS letterhead dimensions from the template');
  }

  const x = extractPositionOffset(headerXml, 'H');
  const y = extractPositionOffset(headerXml, 'V');

  cachedLetterhead = {
    image,
    imagePath,
    templateName: TEMPLATE_NAME,
    templatePath,
    imageSha256: crypto.createHash('sha256').update(image).digest('hex'),
    width,
    height,
    x,
    y,
    pixelWidth: px?.widthPx || null,
    pixelHeight: px?.heightPx || null
  };
  return cachedLetterhead;
}

function letterheadPlacement(letterhead, pageWidth, pageHeight) {
  const isPageBackground = letterhead.height >= pageHeight * 0.65;
  let width = letterhead.width;
  let height = letterhead.height;
  let x = letterhead.x;
  let y = letterhead.y;

  if (isPageBackground) {
    const scale = Math.min(pageWidth / width, pageHeight / height);
    width *= scale;
    height *= scale;
    x = Number.isFinite(x) ? x * scale : (pageWidth - width) / 2;
    y = Number.isFinite(y) ? y * scale : 0;
    return {
      mode: 'page-background',
      x: Math.max(0, x),
      y: Math.max(0, y),
      width,
      height,
      bodyTop: 105
    };
  }

  if (width > pageWidth) {
    const scale = pageWidth / width;
    width *= scale;
    height *= scale;
    if (Number.isFinite(x)) x *= scale;
    if (Number.isFinite(y)) y *= scale;
  }

  if (!Number.isFinite(x)) x = Math.max(0, (pageWidth - width) / 2);
  if (!Number.isFinite(y)) y = 0;

  const bodyTop = Math.max(105, Math.min(220, y + height + 12));
  return {
    mode: 'header-image',
    x: Math.max(0, x),
    y: Math.max(0, y),
    width,
    height,
    bodyTop
  };
}

function officialLetterheadInfo() {
  const letterhead = loadOfficialLetterhead();
  const placement = letterheadPlacement(letterhead, 595.28, 841.89);
  return {
    source: 'official-vrs-docx-template',
    template_name: letterhead.templateName,
    image_path: letterhead.imagePath,
    image_sha256: letterhead.imageSha256,
    original_width_pt: Number(letterhead.width.toFixed(2)),
    original_height_pt: Number(letterhead.height.toFixed(2)),
    pixel_width: letterhead.pixelWidth,
    pixel_height: letterhead.pixelHeight,
    render_mode: placement.mode,
    render_width_pt: Number(placement.width.toFixed(2)),
    render_height_pt: Number(placement.height.toFixed(2)),
    body_top_pt: Number(placement.bodyTop.toFixed(2))
  };
}

function drawOfficialLetterhead(doc, letterhead, placement) {
  const bodyX = doc.page.margins.left;
  const bodyY = doc.page.margins.top;
  doc.image(letterhead.image, placement.x, placement.y, {
    width: placement.width,
    height: placement.height
  });
  doc.x = bodyX;
  doc.y = bodyY;
}

function renderReleasedLetterPdf({ caseId, facts = {}, draft = '', approvedAt }) {
  if (!caseId) throw new Error('Case ID is required for PDF generation');
  if (!safe(draft)) throw new Error('Approved letter text is empty');

  return new Promise((resolve, reject) => {
    try {
      const regularFont = resolveQuicksand(400);
      const boldFont = resolveQuicksand(700);
      const letterhead = loadOfficialLetterhead();

      const pageWidth = 595.28;
      const pageHeight = 841.89;
      const placement = letterheadPlacement(letterhead, pageWidth, pageHeight);
      const doc = new PDFDocument({
        size: 'A4',
        font: regularFont,
        margins: { top: placement.bodyTop, bottom: 55, left: 58, right: 58 },
        info: {
          Title: `VRS Without Prejudice Letter - ${safe(facts.client_name, 'Client')}`,
          Author: 'VRS Labour Law Consultants',
          Subject: `Rendered from official VRS template ${TEMPLATE_NAME}`
        }
      });

      doc.registerFont('Quicksand', regularFont);
      doc.registerFont('Quicksand-Bold', boldFont);

      const chunks = [];
      doc.on('data', chunk => chunks.push(chunk));
      doc.on('end', () => resolve({
        buffer: Buffer.concat(chunks),
        filename: `VRS_WP_${safeFilename(facts.client_name)}_${String(caseId).slice(0, 8).toUpperCase()}.pdf`,
        content_type: 'application/pdf',
        letterhead: officialLetterheadInfo()
      }));
      doc.on('error', reject);

      const renderPageLetterhead = () => {
        drawOfficialLetterhead(doc, letterhead, placement);
      };
      doc.on('pageAdded', renderPageLetterhead);
      renderPageLetterhead();

      const employerName = safe(facts.employer_name, 'Employer');
      const recipientName = safe(facts.recipient_name || facts.employer_contact_name || facts.addressee_name, '');
      const recipientPosition = safe(facts.addressee_position || facts.recipient_position, '');
      const employerEmail = safe(facts.employer_email || facts.employer_contact_email || facts.employer_contact_details, '');
      const reference = safe(facts.case_reference || facts.our_reference || facts.vrs_reference, String(caseId));
      const subject = safe(
        facts.letter_subject || facts.subject_heading,
        facts.dismissal_reason_type ? `${facts.dismissal_reason_type.toUpperCase()} EMPLOYMENT MATTER` : 'EMPLOYMENT MATTER'
      );
      const signatoryName = safe(process.env.VRS_DEFAULT_SIGNATORY || facts.signatory_name, 'Sasha-Lee van Wyk');
      const signatoryTitle = safe(process.env.VRS_DEFAULT_SIGNATORY_TITLE || facts.signatory_title, 'Director & Labour Law Consultant');

      doc.font('Quicksand-Bold').fontSize(11)
        .text('WITHOUT PREJUDICE, PRIVATE & CONFIDENTIAL', { align: 'center', underline: true });
      doc.moveDown(1.2);

      doc.font('Quicksand').fontSize(11).text(formatDate(approvedAt || new Date()));
      doc.moveDown(0.8);
      if (recipientName) doc.text(recipientName);
      if (recipientPosition) doc.text(recipientPosition);
      doc.text(employerName);
      if (employerEmail) doc.text(`SERVED VIA E-MAIL: ${employerEmail}`);
      doc.moveDown(1);

      doc.font('Quicksand-Bold').text(`OUR REFERENCE: ${reference}`);
      doc.text(`RE: ${subject.toUpperCase()}`);
      doc.moveDown(1);

      doc.font('Quicksand').text(safe(facts.letter_salutation, 'Dear Sir / Madam,'));
      doc.moveDown(0.8);

      const blocks = blocksForApprovedDraft({
        draft,
        structure: facts.wp_letter_structure || null
      });

      blocks.forEach(block => {
        if (block.type === 'heading') {
          doc.font('Quicksand-Bold').fontSize(11).text(block.text, { underline: true });
        } else if (block.type === 'bullet') {
          doc.font('Quicksand').fontSize(11).text(`•  ${block.text}`, { indent: 14, lineGap: 2, align: 'justify' });
        } else if (block.type === 'numbered') {
          doc.font(block.title ? 'Quicksand-Bold' : 'Quicksand').fontSize(11);
          if (block.title) {
            doc.text(`${block.number}. ${block.title}`, { indent: 8, lineGap: 2 });
            if (block.text) {
              doc.font('Quicksand').text(block.text, { indent: 8, lineGap: 2, align: 'justify' });
            }
          } else {
            doc.text(`${block.number}. ${block.text}`, { indent: 8, lineGap: 2, align: 'justify' });
          }
        } else {
          doc.font('Quicksand').fontSize(11).text(block.text, { lineGap: 2, align: 'justify' });
        }
        doc.moveDown(0.65);
      });

      doc.moveDown(0.3);
      doc.font('Quicksand').fontSize(11).text(safe(facts.closing_sentence, 'It is trusted that you will find same to be in order.'));
      doc.moveDown(1);
      doc.text('Yours faithfully,');
      doc.moveDown(0.7);
      doc.font('Quicksand-Bold').text(signatoryName);
      doc.font('Quicksand').text(signatoryTitle);
      doc.text('VRS Labour Law Consultants');
      doc.fontSize(9).text(safe(process.env.VRS_ELECTRONIC_SIGNATURE_NOTE, 'Not signed due to electronic submission'));

      doc.end();
    } catch (error) {
      reject(error);
    }
  });
}

module.exports = {
  renderReleasedLetterPdf,
  officialLetterheadInfo
};
