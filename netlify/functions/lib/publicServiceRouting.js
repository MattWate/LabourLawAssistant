const { deadlineStatus } = require('./intakeSafety');

const PUBLIC_SERVICE_FORUMS = Object.freeze({
  GENERAL_GOVERNMENT: {
    forum: 'General Public Service Sector Bargaining Council (GPSSBC)',
    label: 'General national/provincial public service',
    route_code: 'GPSSBC'
  },
  PUBLIC_EDUCATION: {
    forum: 'Education Labour Relations Council (ELRC)',
    label: 'Public education',
    route_code: 'ELRC'
  },
  PUBLIC_HEALTH_SOCIAL: {
    forum: 'Public Health and Social Development Sectoral Bargaining Council (PHSDSBC)',
    label: 'Public health / social development',
    route_code: 'PHSDSBC'
  },
  SAFETY_SECURITY: {
    forum: 'Safety and Security Sectoral Bargaining Council (SSSBC)',
    label: 'SAPS / safety and security',
    route_code: 'SSSBC'
  },
  SANDF: {
    forum: 'Specialist SANDF / military employment-dispute route',
    label: 'SANDF / military',
    route_code: 'SANDF_SPECIAL'
  },
  UNKNOWN: {
    forum: 'Relevant public-service bargaining council, to be confirmed by VRS',
    label: 'Public service — sector not yet confirmed',
    route_code: 'PUBLIC_SERVICE_REVIEW'
  }
});

function clean(value='') {
  return String(value || '').trim().toUpperCase();
}

function publicServiceRoute(facts = {}, now = new Date()) {
  const sectorKey = clean(facts.public_service_sector);
  const route = PUBLIC_SERVICE_FORUMS[sectorKey] || PUBLIC_SERVICE_FORUMS.UNKNOWN;
  const employmentStatus = String(facts.employment_status || '').trim().toLowerCase();
  const dismissed = employmentStatus.includes('dismiss');

  let referral = null;
  if (dismissed && facts.incident_date && route.route_code !== 'SANDF_SPECIAL') {
    const status = deadlineStatus({ track:'UD-MISCONDUCT', incident_date:facts.incident_date }, now);
    referral = {
      type: 'dismissal',
      ordinary_days: 30,
      status,
      note: 'Public-service dismissal referrals are generally subject to the LRA 30-day referral period. An internal appeal should not be assumed to suspend that period.'
    };
  } else if (dismissed && route.route_code !== 'SANDF_SPECIAL') {
    referral = {
      type: 'dismissal',
      ordinary_days: 30,
      status: { status:'UNKNOWN', daysRemaining:null, daysOverdue:null },
      note: 'Public-service dismissal referrals are generally subject to the LRA 30-day referral period. Confirm the dismissal date urgently.'
    };
  }

  return {
    ...route,
    serviceability_status: 'OUT_OF_SCOPE',
    merit_band: 'NOT_ASSESSED',
    merit_assessed: false,
    wp_eligible: false,
    wp_type: null,
    referral,
    internal_appeal_status: facts.public_service_internal_appeal || null
  };
}

function publicServiceClientMessage(route = {}) {
  const referral = route.referral;
  let deadline = '';
  if (referral?.status?.status === 'LAPSED-CONDONATION') {
    deadline = ` The ordinary 30-day dismissal referral period appears to have passed by ${referral.status.daysOverdue ?? 'an unknown number of'} days, so condonation may be required.`;
  } else if (referral?.status?.status === 'WITHIN_WINDOW') {
    deadline = ` The ordinary dismissal referral period is 30 days and approximately ${referral.status.daysRemaining} day(s) appear to remain based on the date provided.`;
  } else if (referral?.ordinary_days === 30) {
    deadline = ' The ordinary dismissal referral period is generally 30 days; VRS should confirm the date and deadline urgently.';
  }

  const appeal = route.internal_appeal_status && !/not applicable|none/i.test(String(route.internal_appeal_status))
    ? ' Do not assume that an internal appeal pauses the statutory referral period.'
    : '';

  return `This appears to be a public-service matter and is outside Justine's automated VRS letter route. The likely dispute forum is the ${route.forum}. This is a routing decision only; Justine has not assessed the merits of the case.${deadline}${appeal}`;
}

module.exports = {
  PUBLIC_SERVICE_FORUMS,
  publicServiceRoute,
  publicServiceClientMessage
};
