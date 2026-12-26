// characters.js — the ten benchmark lives.
//
// Every field here is REAL: names and ids match the RHELM corpus directory names used verbatim
// in DB filenames, event counts and spans come from the narrated DBs, and each blurb was written
// from that character's own week-one narration — not invented. Keep it that way; a fabricated
// detail on the gallery is the first thing a careful visitor would catch.

export const CHARACTERS = [
  {
    id: 'Martin_Keller',
    rawTokens: 1190000,  // 4,756,074 payload chars / 4 (measured 2026-07-28, source != agent)
    name: 'Martin Keller',
    role: 'Embedded systems engineer',
    blurb:
      'A year inside industrial sensor firmware — AT command discrepancies, cellular module ' +
      'bake-offs, a Raspberry Pi testbed on the desk. Threaded through it: meals with Anja and ' +
      'the slow business of a life around the work.',
    events: 5170,
    start: '2024-01-02',
    end: '2024-11-01',
    accent: '#7B61FF',
    recordings: [
      { question: "Build me a dashboard of my whole apartment-search story — every viewing, application, and where each one stands now.",
        file: '2026-08-11T10-29-14_Martin_Keller.json' },
      { question: "When did Lukas and I last actually ride together, and what did we agree about the Black Forest route?",
        file: '2026-08-13T12-31-38_Martin_Keller.json' },
    ],
  },
  {
    id: 'Elena_Morales',
    rawTokens: 530000,   // 2,115,717 chars / 4
    name: 'Elena Morales',
    role: 'Early childhood educator',
    blurb:
      'Slow rhythms and care duties. Classroom documentation for a room full of named children, ' +
      'garden work with Lila Nguyen, morning yoga, and long walks with Oliver — until Oliver ' +
      'turned up limping.',
    events: 2185,
    start: '2024-02-01',
    end: '2024-12-15',
    accent: '#4ade80',
    recordings: [
      { question: "Build me a dashboard of Oliver’s health this year",
        file: '2026-08-06T08-41-15_Elena_Morales.json' },
    ],
  },
  {
    id: 'Jonas_Richter',
    rawTokens: 750000,   // 3,012,214 chars / 4
    name: 'Jonas Richter',
    role: 'Digital policy advocate',
    blurb:
      'Drafting and shipping policy — a European Internet Freedom Summit keynote, an open letter ' +
      'on urban cycling, privacy workshops — against constant logistical friction: a Linux Mint ' +
      'freeze that ate the slides, a double-booked venue.',
    events: 3097,
    start: '2024-02-01',
    end: '2024-12-03',
    accent: '#1CA0FB',
    recordings: [
      { question: "Build me a dashboard of everything I published or presented",
        file: '2026-08-05T09-52-51_Jonas_Richter.json' },
    ],
  },
  {
    id: 'David_R._Ellis',
    rawTokens: 1180000,  // 4,710,756 chars / 4
    name: 'David R. Ellis',
    role: 'Educator & financial literacy writer',
    blurb:
      'Teacher training workshops, blog drafts on financial literacy, and the logistics of a ' +
      'family — packing lists, school assignments, and hotels for the Asheville trip all sharing ' +
      'the same week.',
    events: 5003,
    start: '2024-01-01',
    end: '2024-10-01',
    accent: '#fbbf24',
    recordings: [
      { question: "Build me a dashboard of Jasper's year",
        file: '2026-08-05T09-54-25_David_R._Ellis.json' },
    ],
  },
  {
    id: 'David_Reyes',
    rawTokens: 1470000,  // 5,873,250 chars / 4
    name: 'David Reyes',
    role: 'Ecological field researcher',
    blurb:
      'Field monitoring logistics and the paperwork underneath it — meal record templates, ' +
      'adaptation study summaries, grant preparation — all pursued through a steady drip of ' +
      'operational disruption.',
    events: 5752,
    start: '2024-01-01',
    end: '2024-10-20',
    accent: '#22d3ee',
    recordings: [
      { question: "Build me a dashboard of my field data workflows",
        file: '2026-08-04T18-38-06_David_Reyes.json' },
      { question: "What is Emily Tran responsible for right now on the project?",
        file: '2026-08-13T19-11-49_David_Reyes.json' },
    ],
  },
  {
    id: 'Dr._Alastair_McEwan',
    rawTokens: 630000,   // 2,523,958 chars / 4
    name: 'Dr. Alastair McEwan',
    role: 'Field archaeologist',
    blurb:
      'Surveys along the River Esk that keep being defeated by the world — Fiona MacLeod’s car ' +
      'breaking down near Langholm, impassable ground toward Gilnockie, a failed SD card reader ' +
      'ending a day’s work.',
    events: 2494,
    start: '2024-02-01',
    end: '2024-12-12',
    accent: '#7B61FF',
    recordings: [
      { question: "Build me a dashboard of every survey attempt and how it ended",
        file: '2026-08-04T19-06-54_Dr._Alastair_McEwan.json' },
    ],
  },
  {
    id: 'Dr._Elena_Markovic',
    rawTokens: 950000,   // 3,807,069 chars / 4
    name: 'Dr. Elena Markovic',
    role: 'Aerospace systems engineer',
    blurb:
      'ESA–JAXA deliverables and the fine print of interface control documents — ICD ' +
      'discrepancies between ECSS and JAXA standards — advanced while recovering from a ' +
      'cycling accident.',
    events: 3921,
    start: '2024-01-02',
    end: '2024-10-17',
    accent: '#1CA0FB',
    recordings: [
      { question: "Build me a dashboard of the ESA–JAXA interface issues",
        file: '2026-08-04T18-42-45_Dr._Elena_Markovic.json' },
    ],
  },
  {
    id: 'Dr._Elias_Romero',
    rawTokens: 850000,   // 3,413,477 chars / 4
    name: 'Dr. Elias Romero',
    role: 'Public health researcher',
    blurb:
      'Two tracks running in parallel all year: refining the cafeteria manuscript with Marta ' +
      'Alvarez — walking label calculations, staff feedback loops — and the quieter weight of ' +
      'Nina’s veterinary care.',
    events: 3364,
    start: '2024-02-01',
    end: '2024-12-10',
    accent: '#4ade80',
    recordings: [
      { question: "Build me a dashboard of the whole collaboration with Marta this year — how it evolved, what each of us contributed, where it's heading.",
        file: '2026-08-10T23-24-05_Dr._Elias_Romero.json' },
      { question: "What happened with Nina this year?",
        file: '2026-07-31T11-23-49_Dr._Elias_Romero.json' },
    ],
  },
  {
    id: 'Dr._Marcus_Ellison',
    rawTokens: 1020000,  // 4,094,208 chars / 4
    name: 'Dr. Marcus Ellison',
    role: 'Sociologist',
    blurb:
      'An ASA keynote on Harlem and urban inequality, co-authored eviction data work with Aisha ' +
      'Grant, and a running battle with hardware — a dead MacBook, a Canon AE-1 stuck waiting ' +
      'on parts.',
    events: 4032,
    start: '2024-02-01',
    end: '2024-12-01',
    accent: '#f87171',
    recordings: [
      { question: "How did the ASA keynote come together?",
        file: '2026-07-31T11-09-17_Dr._Marcus_Ellison.json' },
    ],
  },
  {
    id: 'Justice_Arvind_Prakash_Mehra',
    rawTokens: 810000,   // 3,223,992 chars / 4
    name: 'Justice Arvind Prakash Mehra',
    role: 'Judge',
    blurb:
      'A Judicial Integrity Conference keynote drafted through technical friction, the Rose ' +
      'Garden’s maintenance records kept in the same breath, and personal interruptions — ' +
      'Renu’s hospitalization, plans with Priya undone.',
    events: 3332,
    start: '2024-01-01',
    end: '2024-10-03',
    accent: '#fbbf24',
    recordings: [
      { question: "Build me a year-in-review dashboard of everything I actually completed this year — talks, chapters, rulings prep, personal projects.",
        file: '2026-08-11T12-42-20_Justice_Arvind_Prakash_Mehra.json' },
      { question: "What happened with Renu’s hospitalization?",
        file: '2026-07-31T10-51-28_Justice_Arvind_Prakash_Mehra.json' },
    ],
  },
];

export const byId = (id) => CHARACTERS.find((c) => c.id === id);

// "1.2M" / "530K" — raw-token counts are approximations (payload chars / 4), shown with ≈.
export function fmtTokens(n) {
  return n >= 1e6 ? (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M' : Math.round(n / 1e3) + 'K';
}

// Initials for the avatar chip — "Dr. Elena Markovic" → "EM", not "DE".
export function initials(name) {
  return name
    .replace(/^(Dr\.|Justice|Mr\.|Mrs\.|Ms\.)\s+/i, '')
    .split(/\s+/)
    .map((w) => w[0])
    .filter((c) => /[A-Za-z]/.test(c))
    .slice(0, 2)
    .join('')
    .toUpperCase();
}

export function fmtDate(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-GB', {
    day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
  });
}

export function fmtSpan(c) {
  const opts = { month: 'short', timeZone: 'UTC' };
  const s = new Date(c.start + 'T00:00:00Z').toLocaleDateString('en-GB', opts);
  const e = new Date(c.end + 'T00:00:00Z').toLocaleDateString('en-GB', opts);
  return `${s}–${e} 2024`;
}
