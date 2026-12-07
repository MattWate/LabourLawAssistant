const { getClaudeModel, anthropicHeaders, modelAuditMetadata } = require('./claudeConfig');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const { recordAiUsage } = require('./aiUsage');

const GOVERNANCE_GEMINI_MODEL = process.env.GOVERNANCE_GEMINI_MODEL || 'gemini-3.8-flash';
const { markClaudeInference } = require('./factProvenance');

const TRACK_TO_CATEGORY = {
  'UD-MISCONDUCT': 'Dismissed',
  'UD-POOR_PERFORMANCE': 'Dismissed',
  'UD-INCAPACITY': 'Dismissed',
  'UD-RETRENCHMENT': 'Dismissed',
  CD: 'Resigned',
  AUD: 'Discrimination',
  ULP: 'Advisory',
  PDA: 'Advisory',
  ANC: 'Advisory'
};

const TRACK_TO_REASON = {
  'UD-MISCONDUCT': 'Misconduct',
  'UD-POOR_PERFORMANCE': 'Poor Performance',
  'UD-INCAPACITY': 'Incapacity',
  'UD-RETRENCHMENT': 'Retrenchment'
};

const ADVISORY_TOPIC_MAP = {
  E1_WARNING: 'Warning',
  E2_GRIEVANCE: 'Grievance',
  E3_HEARING_PREP: 'Hearing Prep',
  E4_BCEA_QUERY: 'BCEA query',
  E5_REFERENCE_DEMAND: 'Reference letter',
  E6_PAY_DISPUTE: 'Pay Issue',
  WARNING: 'Warning',
  SUSPENSION: 'Suspension',
  GRIEVANCE: 'Grievance',
  PAY_DISPUTE: 'Pay Issue',
  HEARING_PREP: 'Hearing Prep'
};

const OVERRIDE_ALIASES = {
  WHISTLEBLOWER: 'PROTECTED_DISCLOSURE',
  PROTECTED_DISCLOSURE: 'PROTECTED_DISCLOSURE',
  SUSPENSION_WITHOUT_PAY: 'SUSPENSION_WITHOUT_PAY',
  UNION_ACTIVITY: 'UNION_ACTIVITY',
  NON_PAYMENT_OF_SALARY: 'SUSTAINED_NON_PAYMENT',
  SUSTAINED_NON_PAYMENT: 'SUSTAINED_NON_PAYMENT',
  SICK_LEAVE_OR_HIV: 'HIV_OR_SICK_LEAVE',
  HIV_OR_SICK_LEAVE: 'HIV_OR_SICK_LEAVE',
  HAZARDOUS_WORK_REFUSAL: 'HAZARDOUS_WORK_REFUSAL',
  PROTECTED_GROUND_DISCRIMINATION: 'PROTECTED_GROUND_DISCRIMINATION',
  SHAM_RETRENCHMENT: 'SHAM_RETRENCHMENT',
  PREGNANCY: 'PREGNANCY'
};

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : value;
}

function parseJsonOnly(text = '') {
  const cleaned = String(text || '')
    .replace(/```json/gi, '')
    .replace(/```/g, '')
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch (firstError) {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw firstError;
  }
}

function normaliseTrack(track) {
  const value = String(track || '').trim().toUpperCase().replace(/\s+/g, '_');
  const map = {
    'UD_MISCONDUCT': 'UD-MISCONDUCT',
    'UD-CONDUCT': 'UD-MISCONDUCT',
    'UD_CONDUCT': 'UD-MISCONDUCT',
    'UD_POOR_PERFORMANCE': 'UD-POOR_PERFORMANCE',
    'UD-POORPERF': 'UD-POOR_PERFORMANCE',
    'UD_POORPERF': 'UD-POOR_PERFORMANCE',
    'UD_INCAPACITY': 'UD-INCAPACITY',
    'UD_RETRENCH': 'UD-RETRENCHMENT',
    'UD_RETRENCHMENT': 'UD-RETRENCHMENT',
    'CONSTRUCTIVE_DISMISSAL': 'CD',
    'AUTOMATICALLY_UNFAIR_DISMISSAL': 'AUD',
    'UNFAIR_LABOUR_PRACTICE': 'ULP',
    'PRE_DISMISSAL_ADVISORY': 'PDA',
    'ANCILLARY': 'ANC',
    'ANCILLARY_ADVISORY': 'ANC'
  };
  return map[value] || (['UD-MISCONDUCT', 'UD-POOR_PERFORMANCE', 'UD-INCAPACITY', 'UD-RETRENCHMENT', 'CD', 'AUD', 'ULP', 'PDA', 'ANC'].includes(value) ? value : null);
}

function normaliseOverrideFlags(flags = []) {
  if (!Array.isArray(flags)) return [];
  return [...new Set(flags.map(flag => OVERRIDE_ALIASES[String(flag || '').trim().toUpperCase()]).filter(Boolean))];
}

function normaliseLanguage(value = '') {
  const text = String(value || '').trim();
  const lower = text.toLowerCase();
  if (!lower) return 'Unknown';
  if (lower.includes('afrikaans')) return 'Afrikaans';
  if (lower.includes('isizulu') || lower === 'zulu' || lower.includes(' zulu')) return 'isiZulu';
  if (lower.includes('isixhosa') || lower === 'xhosa' || lower.includes(' xhosa')) return 'isiXhosa';
  if (lower.includes('english')) return 'English';
  if (lower === 'unknown' || lower === 'undetermined') return 'Unknown';
  return 'Other';
}

function boolOrNull(value) {
  if (value === true || value === false || value === null) return value;
  const text = String(value || '').trim().toLowerCase();
  if (['true', 'yes', 'y'].includes(text)) return true;
  if (['false', 'no', 'n'].includes(text)) return false;
  return null;
}

function cleanHydratedFacts(input = {}) {
  const allowed = [
    'incident_date', 'dismissal_reason_type', 'misconduct_category', 'conduct_admission', 'length_of_service',
    'gross_monthly_salary', 'hearing_held', 'paid_suspension', 'prior_warnings',
    'pip_given', 'pip_duration', 'narrative', 'employment_status', 'advisory_topic',
    'proc_notice', 'proc_rep', 'proc_chair', 'proc_consultation', 'protected_ground',
    'performance_standards_communicated', 'training_provided', 'performance_control',
    'team_meeting_standards', 'retrenchment_consultation', 's189_notice',
    'selection_criteria_objective', 'retrenchment_alternatives', 'severance_pay',
    'role_refilled', 'employer_name', 'employer_contact_details', 'contract_type', 'sector'
  ];

  const hydrated = {};
  allowed.forEach(key => {
    if (!(key in input)) return;
    const value = cleanString(input[key]);
    if (value === undefined || value === '') return;
    hydrated[key] = value;
  });

  ['hearing_held', 'paid_suspension', 'pip_given', 'proc_notice', 'proc_rep', 'proc_chair', 'proc_consultation', 's189_notice', 'selection_criteria_objective', 'retrenchment_alternatives'].forEach(key => {
    if (key in hydrated) hydrated[key] = boolOrNull(hydrated[key]);
  });

  if (hydrated.narrative && !hydrated.incident_description) {
    hydrated.incident_description = hydrated.narrative;
    delete hydrated.narrative;
  }

  if (hydrated.gross_monthly_salary !== undefined) {
    hydrated.salary = hydrated.gross_monthly_salary;
  }
  if (hydrated.length_of_service !== undefined) {
    hydrated.tenure = hydrated.length_of_service;
  }

  return hydrated;
}

function toCompatibilityShape(governance = {}) {
  const primaryTrack = governance.primary_track || null;
  const hydrated = governance.hydrated_facts || {};
  const advisoryTopic = governance.advisory_topic || hydrated.advisory_topic || null;
  const category = TRACK_TO_CATEGORY[primaryTrack] || hydrated.employment_status || 'Ambiguous';
  return {
    category,
    dismissal_reason_type: TRACK_TO_REASON[primaryTrack] || hydrated.dismissal_reason_type || null,
    advisory_topic: ADVISORY_TOPIC_MAP[advisoryTopic] || advisoryTopic || null,
    confidence: typeof governance.confidence === 'number' ? governance.confidence : 0
  };
}

function normaliseGovernance(raw = {}, source = 'claude') {
  const primaryTrack = normaliseTrack(raw.primary_track);
  const secondaryTrack = normaliseTrack(raw.secondary_track);
  const rawAdvisoryTopic = cleanString(raw.advisory_topic) || null;
  const advisoryTopic = ['ANC', 'PDA', 'ULP'].includes(primaryTrack) ? rawAdvisoryTopic : null;
  const overrideFlags = normaliseOverrideFlags(raw.override_flags);
  const hydratedFacts = cleanHydratedFacts(raw.hydrated_facts || raw.extracted_fields || raw.case_facts || {});

  if (primaryTrack) hydratedFacts.track = primaryTrack;
  if (secondaryTrack) hydratedFacts.secondary_track = secondaryTrack;
  if (advisoryTopic) {
    hydratedFacts.advisory_topic = ADVISORY_TOPIC_MAP[advisoryTopic] || advisoryTopic;
    hydratedFacts.ancillary_topic = hydratedFacts.advisory_topic;
  }
  if (overrideFlags.length) hydratedFacts.override_flags = overrideFlags;

  const language = normaliseLanguage(raw.input_language_detected || raw.language_detected || '');
  const languageConfidence = Number(raw.input_language_confidence || raw.language_confidence || 0);
  const englishInterpretation = cleanString(raw.normalized_english_interpretation || raw.english_interpretation || '') || null;

  const normalised = {
    source,
    ok: Boolean(primaryTrack || Object.keys(hydratedFacts).length || overrideFlags.length),
    primary_track: primaryTrack,
    secondary_track: secondaryTrack,
    advisory_topic: advisoryTopic,
    override_flags: overrideFlags,
    hydrated_facts: hydratedFacts,
    confidence: Number(raw.confidence || 0),
    confidence_per_field: raw.confidence_per_field || {},
    reasoning: cleanString(raw.reasoning) || null,
    input_language_detected: language,
    input_language_confidence: languageConfidence,
    normalized_english_interpretation: englishInterpretation,
    raw_response: raw
  };

  return { ...normalised, compatibility: toCompatibilityShape(normalised) };
}

function buildGovernancePrompt({ narrative = '', existingFacts = {} }) {
  const safeFacts = JSON.stringify(existingFacts || {}, null, 2);
  return `You are the governance intake layer of the Justine Labour Law Assistant for South African labour-law matters.

Your job is to classify the matter and hydrate structured case facts from the user's narrative. You do not draft advice. You do not make the final decision. You prepare structured facts for a deterministic scoring engine.

Return ONLY valid JSON. No markdown fences. No commentary.

Primary track enum:
- UD-MISCONDUCT
- UD-POOR_PERFORMANCE
- UD-INCAPACITY
- UD-RETRENCHMENT
- CD
- AUD
- ULP
- PDA
- ANC

ANC advisory_topic enum:
- E1_WARNING
- E2_GRIEVANCE
- E3_HEARING_PREP
- E4_BCEA_QUERY
- E5_REFERENCE_DEMAND
- E6_PAY_DISPUTE

Override flags enum:
- PREGNANCY
- WHISTLEBLOWER
- SUSPENSION_WITHOUT_PAY
- UNION_ACTIVITY
- NON_PAYMENT_OF_SALARY
- SICK_LEAVE_OR_HIV
- HAZARDOUS_WORK_REFUSAL
- PROTECTED_GROUND_DISCRIMINATION
- SHAM_RETRENCHMENT

Supported client input languages for launch:
- English
- Afrikaans
- isiZulu
- isiXhosa

Language handling rules:
- Detect the dominant language of the user's narrative. Code-switching is allowed.
- If the narrative is in Afrikaans, isiZulu or isiXhosa, provide a faithful English interpretation in "normalized_english_interpretation".
- If the narrative is already English, "normalized_english_interpretation" may repeat it or be null.
- Never discard, rewrite or replace the original user narrative. The original is stored separately by the application.
- Do not add facts that are not present in the original narrative when translating or normalising.
- Always return structured field values in English where practical so the downstream scoring engine remains language-stable.

Important rules:
- If the user is still employed and describes a warning, grievance, suspension or pay dispute, primary_track is usually ANC unless the narrative clearly fits PDA or ULP.
- "final written warning" maps to advisory_topic E1_WARNING.
- "suspended without pay" or "suspension without pay" must set override_flags to include SUSPENSION_WITHOUT_PAY and hydrated_facts.paid_suspension to false.
- If the narrative says there was no hearing, set hydrated_facts.hearing_held to false.
- If a fact is not clear at confidence >= 0.7, set it to null or omit it.
- DATE SAFETY: Never infer or guess a year. Only populate incident_date when the user's own narrative contains an explicit day/month/year or an unambiguous ISO/full date including the year. If the user says only "19 October", "last Friday", "in October" or similar, incident_date must be null/omitted so the client is asked to confirm the exact date.
- Adjacent statutes such as OHS Act protected-role analysis may be flagged in reasoning but must not become a special track.
- Preserve the user's narrative once. Do not duplicate it.

Return this JSON shape exactly:
{
  "primary_track": "ANC",
  "secondary_track": null,
  "advisory_topic": "E1_WARNING",
  "override_flags": [],
  "confidence": 0.0,
  "reasoning": "one concise sentence",
  "input_language_detected": "English|Afrikaans|isiZulu|isiXhosa|Other|Unknown",
  "input_language_confidence": 0.0,
  "normalized_english_interpretation": "faithful English interpretation of the full user narrative, or null if unnecessary",
  "hydrated_facts": {
    "incident_date": null,
    "dismissal_reason_type": null,
    "misconduct_category": null,
    "conduct_admission": null,
    "length_of_service": null,
    "gross_monthly_salary": null,
    "hearing_held": null,
    "paid_suspension": null,
    "prior_warnings": null,
    "pip_given": null,
    "pip_duration": null,
    "narrative": "the user's intake narrative if useful",
    "employment_status": null,
    "advisory_topic": null
  },
  "confidence_per_field": {}
}

Existing facts already captured:
${safeFacts}

User intake narrative:
${narrative}`;
}

async function callClaude(prompt) {
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new Error('ANTHROPIC_API_KEY is not configured');
  }

  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: anthropicHeaders(),
    body: JSON.stringify({
      model: getClaudeModel(),
      max_tokens: 1800,
system: 'Return valid JSON only. You are a legal intake classification and data extraction layer, not a legal adviser.',
      messages: [{ role: 'user', content: prompt }]
    })
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Claude governance call failed: ${response.status} ${text.slice(0, 300)}`);
  }

  const data = await response.json();
  const text = (data.content || []).map(item => item.text || '').join('\n').trim();
  return { parsed: parseJsonOnly(text), usage: data.usage || {}, requestId: data.id || null };
}

async function callGemini(prompt) {
  if (!process.env.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY is not configured');
  }
  const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
  const model = genAI.getGenerativeModel({
    model: GOVERNANCE_GEMINI_MODEL,
    generationConfig: { responseMimeType: 'application/json' }
  });
  const result = await model.generateContent([
    { text: 'Return valid JSON only. You are a legal intake classification and data extraction layer, not a legal adviser.\n\n' + prompt }
  ]);
  return {
    parsed: parseJsonOnly(result.response.text()),
    usage: result.response.usageMetadata || {},
    requestId: result.response.responseId || null
  };
}

async function classifyAndHydrateMatter({
  narrative = '',
  existingFacts = {},
  supabase = null,
  caseId = null,
  clientReference = null,
  correlationId = null,
  purpose = 'governance'
}) {
  const prompt = buildGovernancePrompt({ narrative, existingFacts });
  const startedAt = new Date().toISOString();
  let claudeError = null;

  try {
    const claudeResult = await callClaude(prompt);
    const governance = normaliseGovernance(claudeResult.parsed, 'claude');
    governance.log = {
      provider: 'anthropic',
      model: getClaudeModel(),
      started_at: startedAt,
      completed_at: new Date().toISOString(),
      status: 'success',
      input_summary: String(narrative || '').slice(0, 500),
      output: governance.raw_response,
      usage: claudeResult.usage || null,
      provider_request_id: claudeResult.requestId || null
    };
    await recordAiUsage(supabase, {
      provider: 'anthropic', model: getClaudeModel(), purpose,
      usage: claudeResult.usage, caseId, clientReference, correlationId,
      status: 'success', providerRequestId: claudeResult.requestId,
      startedAt, completedAt: governance.log.completed_at,
      metadata: { source: 'governance', fallback: false }
    });
    return governance;
  } catch (error) {
    claudeError = error;
  }

  try {
    const geminiResult = await callGemini(prompt);
    const governance = normaliseGovernance(geminiResult.parsed, 'gemini');
    governance.log = {
      provider: 'google',
      model: GOVERNANCE_GEMINI_MODEL,
      started_at: startedAt,
      completed_at: new Date().toISOString(),
      status: 'success_fallback',
      fallback_from: 'anthropic',
      fallback_reason: claudeError?.message || 'Anthropic governance unavailable',
      input_summary: String(narrative || '').slice(0, 500),
      output: governance.raw_response,
      usage: geminiResult.usage || null,
      provider_request_id: geminiResult.requestId || null
    };
    await recordAiUsage(supabase, {
      provider: 'google', model: GOVERNANCE_GEMINI_MODEL, purpose,
      usage: geminiResult.usage, caseId, clientReference, correlationId,
      status: 'success_fallback', providerRequestId: geminiResult.requestId,
      startedAt, completedAt: governance.log.completed_at,
      metadata: { source: 'governance', fallback_from: 'anthropic', fallback_reason: claudeError?.message || null }
    });
    return governance;
  } catch (geminiError) {
    return {
      source: 'fallback',
      ok: false,
      primary_track: null,
      secondary_track: null,
      advisory_topic: null,
      override_flags: [],
      hydrated_facts: {},
      confidence: 0,
      confidence_per_field: {},
      reasoning: null,
      input_language_detected: 'unknown',
      input_language_confidence: 0,
      normalized_english_interpretation: null,
      compatibility: { category: 'Ambiguous', dismissal_reason_type: null, advisory_topic: null, confidence: 0 },
      log: {
        provider: 'multi-provider',
        model: `${getClaudeModel()} -> ${GOVERNANCE_GEMINI_MODEL}`,
        started_at: startedAt,
        completed_at: new Date().toISOString(),
        status: 'failed_all_providers',
        error: `Anthropic: ${claudeError?.message || 'unavailable'} | Gemini: ${geminiError.message}`,
        input_summary: String(narrative || '').slice(0, 500)
      }
    };
  }
}

function mergeGovernanceFacts(existingFacts = {}, governance = {}) {
  const hydrated = governance?.hydrated_facts || {};
  const merged = { ...existingFacts };
  const inferenceSource = governance.source === 'gemini' ? 'gemini_inference' : governance.source === 'claude' ? 'claude_inference' : 'ai_inference';

  Object.entries(hydrated).forEach(([key, value]) => {
    if (value === undefined || value === '' || value === null) return;
    if (merged[key] === undefined || merged[key] === null || merged[key] === '') {
      merged[key] = value;
      const confidence = Number(governance.confidence_per_field?.[key] ?? governance.confidence ?? 0);
      Object.assign(merged, markClaudeInference(merged, key, {
        source: inferenceSource,
        confidence
      }));
    }
  });

  if (governance.primary_track && !merged.track) {
    merged.track = governance.primary_track;
    Object.assign(merged, markClaudeInference(merged, 'track', { source: inferenceSource, confidence: governance.confidence }));
  }
  if (governance.secondary_track && !merged.secondary_track) {
    merged.secondary_track = governance.secondary_track;
    Object.assign(merged, markClaudeInference(merged, 'secondary_track', { source: inferenceSource, confidence: governance.confidence }));
  }
  if (governance.advisory_topic && !merged.advisory_topic) {
    merged.advisory_topic = ADVISORY_TOPIC_MAP[governance.advisory_topic] || governance.advisory_topic;
    merged.ancillary_topic = merged.advisory_topic;
    Object.assign(merged, markClaudeInference(merged, 'advisory_topic', { source: inferenceSource, confidence: governance.confidence }));
    Object.assign(merged, markClaudeInference(merged, 'ancillary_topic', { source: inferenceSource, confidence: governance.confidence }));
  }

  const confirmedFlags = Array.isArray(existingFacts.override_flags) ? existingFacts.override_flags : [];
  if (confirmedFlags.length) merged.override_flags = [...new Set(confirmedFlags)];

  if (Array.isArray(governance.override_flags) && governance.override_flags.length) {
    merged._candidate_override_flags = [...new Set(governance.override_flags)];
    Object.assign(merged, markClaudeInference(merged, '_candidate_override_flags', {
      source: inferenceSource,
      confidence: governance.confidence
    }));
  }

  merged.governance_degraded = governance.ok !== true;
  merged.governance_status = governance.ok === true ? 'available' : 'fallback';
  merged.governance_error = governance.ok === true ? null : (governance.log?.error || 'Governance extraction unavailable');

  merged.llm_governance = {
    source: governance.source,
    ok: governance.ok,
    primary_track: governance.primary_track,
    secondary_track: governance.secondary_track,
    advisory_topic: governance.advisory_topic,
    override_flags: governance.override_flags,
    confidence: governance.confidence,
    confidence_per_field: governance.confidence_per_field,
    reasoning: governance.reasoning,
    input_language_detected: governance.input_language_detected || 'unknown',
    input_language_confidence: Number(governance.input_language_confidence || 0),
    normalized_english_interpretation: governance.normalized_english_interpretation || null
  };

  if (governance.input_language_detected && !['unknown','Unknown'].includes(governance.input_language_detected)) {
    merged.input_language_detected = governance.input_language_detected;
    merged.input_language_confidence = Number(governance.input_language_confidence || 0);
  }
  if (governance.normalized_english_interpretation) {
    merged.normalized_english_interpretation = governance.normalized_english_interpretation;
  }

  merged.llm_call_logs = [...(Array.isArray(existingFacts.llm_call_logs) ? existingFacts.llm_call_logs : []), governance.log].filter(Boolean);

  return merged;
}

module.exports = {
  classifyAndHydrateMatter,
  mergeGovernanceFacts,
  normaliseGovernance,
  normaliseLanguage,
  toCompatibilityShape
};