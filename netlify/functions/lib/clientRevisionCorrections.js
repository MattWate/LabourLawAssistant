function extractExplicitClientCorrections(changes = '', facts = {}) {
  const text = String(changes || '').trim();
  const patch = {};
  const metadata = { ...(facts._fact_metadata || {}) };

  const serviceMatch = text.match(/(?:service|worked|working|employed|employment)[^.!?]{0,60}?\b((?:just\s+over|over|approximately|about|nearly)?\s*(?:\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)\s+years?)\b/i);
  if (serviceMatch) {
    const value = serviceMatch[1].replace(/\s+/g, ' ').trim();
    patch.length_of_service = value;
    patch.tenure = value;
    metadata.length_of_service = {
      source: 'client_revision_correction',
      confirmed: true,
      confidence: 1,
      evidence: text.slice(0, 500),
      captured_at: new Date().toISOString()
    };
    metadata.tenure = { ...metadata.length_of_service };
  }

  if (Object.keys(patch).length) patch._fact_metadata = metadata;
  return patch;
}

module.exports = { extractExplicitClientCorrections };
