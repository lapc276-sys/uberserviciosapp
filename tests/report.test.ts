import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildAnalysis } from '../lib/vision/estimate';
import { EMPTY_SOIL, type RawRoomObservation } from '../lib/vision/types';
import { buildJobReport, hoursText, type JobReport } from '../lib/reports/job';
import { coerceBrief, type JobBrief } from '../lib/reports/brief';
import { reportPath, reportToken, verifyReportToken } from '../lib/reports/link';
import { quoteSpread } from '../lib/vision/pricing';

/** A JPEG that is only headers — enough for the route's frame checks. */
function jpeg(width: number, height: number): string {
  const app0 = [0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00];
  const sof0 = [
    0xff, 0xc0, 0x00, 0x11, 0x08,
    height >> 8, height & 0xff, width >> 8, width & 0xff,
    0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  ];
  const bytes = Buffer.from([0xff, 0xd8, ...app0, ...sof0, 0xff, 0xd9]);
  return `data:image/jpeg;base64,${bytes.toString('base64')}`;
}

/**
 * The job report: what a company or a cleaner reads before saying yes.
 *
 * The rules that matter are the ones a screenshot would not catch: no minutes
 * per room (a target is something people work to), no money (it is sent to
 * the person doing the job), every sentence from a number, and what the
 * customer said kept away from the model and the price.
 */

const kitchen: RawRoomObservation = {
  type: 'kitchen',
  confidence: 0.9,
  objects: [
    { name: 'oven', count: 1, confidence: 0.9 },
    { name: 'refrigerator', count: 1, confidence: 0.9 },
    { name: 'stove', count: 1, confidence: 0.85 },
  ],
  materials: [{ name: 'natural_stone', confidence: 0.8 }],
  tidying: { toClear: 12, elsewhere: 6, dishes: 10 },
  damage: [{ kind: 'cabinet', confidence: 0.7 }],
  soil: { ...EMPTY_SOIL, grease: 70, dust: 40, clutter: 60 },
};

const bathroom: RawRoomObservation = {
  type: 'bathroom',
  confidence: 0.9,
  objects: [
    { name: 'toilet', count: 1, confidence: 0.9 },
    { name: 'shower', count: 1, confidence: 0.9 },
  ],
  soil: { ...EMPTY_SOIL, dust: 5, stains: 8 },
};

const bedroom: RawRoomObservation = {
  type: 'bedroom',
  confidence: 0.85,
  objects: [{ name: 'bed', count: 1, confidence: 0.9 }],
  tidying: { toClear: 2, elsewhere: 0, dishes: 0 },
  soil: { ...EMPTY_SOIL, dust: 20, clutter: 20 },
};

const brief: JobBrief = {
  name: 'Ana',
  request: 'Por favor los zócalos del pasillo.',
  visit: { when: 'next_week', timeOfDay: 'morning', kids: true, pets: 'dog', frequency: 'biweekly', products: 'eco', tools: 'bring' },
  repairs: [{ place: 'Cocina', items: ['gabinete o cajón roto'] }],
  lang: 'es',
};

function report(
  rooms: RawRoomObservation[] = [kitchen, bathroom, bedroom],
  {
    serviceSlug = 'house-cleaning',
    depthChoices = {
      'kitchen:oven': 'deep',
      'kitchen:declutter': 'deep',
      'kitchen:dishes': 'surface',
      // Said yes to in the walkthrough, never seen by the final look.
      'kitchen:microwave': 'deep',
    } as Record<string, 'surface' | 'deep'>,
    withBrief = true,
  } = {},
): { built: JobReport; analysis: ReturnType<typeof buildAnalysis> } {
  const analysis = buildAnalysis(rooms, { serviceSlug, source: 'vision-llm', depthChoices });
  const built = buildJobReport(
    { id: 'vis_test', serviceSlug, city: 'Brooklyn', createdAt: '2026-12-02T15:00:00.000Z', analysis },
    withBrief ? brief : undefined,
  );
  return { built, analysis };
}

test('no minutes per room, anywhere: the rooms are ranked, never timed', () => {
  const { built, analysis } = report();
  assert.ok(analysis.rooms.every((r) => r.estimatedMinutes > 0), 'the analysis does have per-room minutes');

  for (const room of built.rooms) {
    for (const [key, value] of Object.entries(room)) {
      if (typeof value === 'number') assert.equal(key, 'level', `a number in a room card: ${key}`);
    }
    const words = JSON.stringify(room);
    assert.doesNotMatch(words, /\bmin\b|minuto/i, `a duration in ${room.label}`);
  }
  // The plan keeps its order and its warnings, not its clock.
  assert.ok(built.plan && built.plan.steps.length > 0);
  assert.ok(built.plan!.steps.every((s) => s.minutes === 0 && s.startsAt === 0));
  assert.equal(built.plan!.handsOnMinutes, 0);
  assert.ok(analysis.crewPlan!.steps.some((s) => s.minutes > 0), 'the stored plan is untouched');

  // Ranked heaviest first: the kitchen, with its grease, dishes and oven.
  assert.equal(built.rooms[0].label, 'Cocina');
  const order = built.rooms.map((r) => analysis.rooms.find((a) => a.type === r.type)!.estimatedMinutes);
  assert.deepEqual(order, [...order].sort((a, b) => b - a));
});

test('no money anywhere in the report', () => {
  const { built } = report();
  const all = JSON.stringify(built);
  assert.doesNotMatch(all, /\$|USD|precio:|margen|cost/i);
  assert.ok(!('quote' in built) && !('price' in built));
});

test('the hours are the quote’s, with the same band the price was given', () => {
  const { built, analysis } = report();
  assert.equal(built.hours.minutes, analysis.totalMinutes);
  const spread = quoteSpread(analysis.confidence);
  assert.ok(Math.abs(built.hours.low - analysis.totalMinutes * (1 - spread)) <= 2.5);
  assert.ok(Math.abs(built.hours.high - analysis.totalMinutes * (1 + spread)) <= 2.5);
  assert.equal(built.hours.low % 5, 0);
  assert.equal(built.hours.high % 5, 0);
  // The headline does not claim a precision the band denies.
  assert.equal(built.hours.about % 5, 0);
  assert.ok(Math.abs(built.hours.about - analysis.totalMinutes) <= 2.5);
  assert.equal(built.hours.people, analysis.recommendedPros);
  assert.equal(hoursText(165), '2 h 45 min');
  assert.equal(hoursText(180), '3 h');
  assert.equal(hoursText(40), '40 min');
});

test('the words come from the scores: level 3 and up is named, the rest is not', () => {
  const { built } = report();
  const k = built.rooms.find((r) => r.label === 'Cocina')!;
  assert.deepEqual(k.dirt, ['Grasa acumulada', 'Polvo visible en superficies y bordes']);
  assert.equal(k.level, 4);
  assert.equal(k.state, 'Sucio');
  // Counted, so the clutter score is said as the count, not as a second line.
  assert.ok(!k.dirt.some((d) => /desorden/i.test(d)));
  assert.equal(k.clearing, 'Unas 12 cosas por apartar de suelos y encimeras para poder limpiar');
  assert.match(built.summary, /^La mayor parte del trabajo está en la cocina \(grasa acumulada\)/);
  assert.equal(k.heaviest, true);
});

test('what the customer said yes to is an instruction; what they declined is not in the hours', () => {
  const { built } = report();
  const k = built.rooms.find((r) => r.label === 'Cocina')!;
  assert.ok(k.asked.includes('Limpia el horno por dentro'));
  // Ranked by the minutes it was charged, said without them.
  assert.equal(k.effort, 'Lo que más tiempo lleva: el horno');
  assert.ok(k.asked.includes('Lleva cada cosa a su sitio: unas 6 son de otro cuarto'));
  assert.ok(k.notAsked.includes('No pidió lavar los platos (hay unas 10 piezas)'));
  // The fridge was seen but never asked about: on a standard clean that is not news.
  assert.ok(!k.asked.some((a) => /nevera/.test(a)));
  // Yes to the microwave, but the final look saw no microwave: flagged, not hidden.
  assert.deepEqual(built.askedUnpriced, ['Limpia el microondas por dentro (Cocina)']);
});

test('with a yes, everything counted is in the hours, so the crew reads all of it', () => {
  // The question is only asked from six dishes and five things up, but a yes
  // is charged from the first. A count that came back lower the second time
  // was in the price and not in the report: work nobody would have done.
  const few = { ...kitchen, tidying: { toClear: 4, elsewhere: 1, dishes: 3 } };
  const yes = { 'kitchen:declutter': 'deep', 'kitchen:dishes': 'deep' } as const;
  const { built, analysis } = report([few], { depthChoices: { ...yes } });
  const without = report([few], { depthChoices: {} });
  assert.ok(analysis.totalMinutes > without.analysis.totalMinutes, 'they are charged');
  assert.deepEqual(built.rooms[0].asked, ['Lleva cada cosa a su sitio: 1 es de otro cuarto', 'Lava los platos y las ollas: unas 3 piezas']);
  assert.deepEqual(built.askedUnpriced, []);
  // Nobody asked for them and nobody paid: three dishes are not worth a line.
  assert.deepEqual(without.built.rooms[0].asked, []);
  assert.deepEqual(without.built.rooms[0].notAsked, []);

  // A yes, and the final look counted none: nothing was charged, and that is
  // said like any other yes that never reached the hours.
  const none = report([{ ...kitchen, tidying: { toClear: 4, elsewhere: 0, dishes: 0 } }], { depthChoices: { ...yes } });
  assert.deepEqual(none.built.rooms[0].asked, []);
  assert.deepEqual(none.built.askedUnpriced, ['Lleva cada cosa a su sitio (Cocina)', 'Lava los platos y las ollas (Cocina)']);

  // An analysis from before anything was counted keeps its own words.
  const { tidying: _, ...older } = kitchen;
  const old = report([older], { depthChoices: { 'kitchen:declutter': 'deep' } });
  assert.deepEqual(old.built.rooms[0].asked, ['Ordena lo que está fuera de sitio']);
  assert.deepEqual(old.built.askedUnpriced, []);
});

test('unanswered tidying is said as not asked, and never as work to do', () => {
  const { built } = report(undefined, { depthChoices: {} });
  const k = built.rooms.find((r) => r.label === 'Cocina')!;
  assert.deepEqual(k.asked, []);
  assert.ok(k.notAsked.some((l) => /parecen de otro cuarto\. No se preguntó/.test(l)));
  assert.ok(k.notAsked.some((l) => /piezas por lavar\. No se preguntó y no está en las horas/.test(l)));
});

test('on a deep clean, a "no" is what the crew has to be told', () => {
  const { built } = report(undefined, { serviceSlug: 'deep-cleaning', depthChoices: { 'kitchen:refrigerator': 'surface' } });
  const k = built.rooms.find((r) => r.label === 'Cocina')!;
  assert.ok(k.notAsked.includes('No pidió: limpia la nevera por dentro'));
  assert.equal(built.service, 'Limpieza a fondo');
});

test('surfaces and damage are said in the room they are in', () => {
  const { built } = report();
  const k = built.rooms.find((r) => r.label === 'Cocina')!;
  assert.equal(k.care.length, 1);
  assert.match(k.care[0], /^Piedra natural: producto pH neutro y secado a mano, nada ácido encima/);
  assert.match(k.damage ?? '', /^Ya estaba así en el recorrido: gabinete o cajón roto\./);
  const b = built.rooms.find((r) => r.label === 'Baño')!;
  assert.deepEqual(b.care, []);
  assert.equal(b.damage, undefined);
});

test('what is easy is said as plainly as what is hard', () => {
  const { built } = report();
  const b = built.rooms.find((r) => r.label === 'Baño')!;
  assert.ok(b.level <= 2);
  assert.deepEqual(b.dirt, []);
  assert.ok(built.easy.includes('Solo hace falta mantenimiento en el baño y el dormitorio.'), built.easy.join(' | '));
  assert.ok(built.easy.includes('No se vio pelo en ningún cuarto.'));
  assert.ok(built.easy.includes('Sin moho en el baño.'));
  // The kitchen has grease and twelve things on the counters: neither is "easy".
  assert.ok(!built.easy.some((l) => /grasa|apartar/.test(l)));
});

test('repeated rooms are numbered exactly as the crew plan numbers them', () => {
  const { built } = report([kitchen, bathroom, { ...bathroom, soil: { ...EMPTY_SOIL, mold: 60 } }]);
  const labels = built.rooms.map((r) => r.label).sort();
  assert.deepEqual(labels, ['Baño 1', 'Baño 2', 'Cocina']);
  const planRooms = new Set(built.plan?.steps.map((s) => s.room));
  for (const label of labels) assert.ok(planRooms.has(label), `${label} is named the same in the plan`);
  assert.ok(built.rooms.find((r) => r.label === 'Baño 2')!.dirt.includes('Moho visible'));
  assert.ok(!built.easy.some((l) => /moho/.test(l)), 'one bathroom has mould: no "sin moho"');
});

test('the household comes from the brief and is labelled for the crew', () => {
  const { built } = report();
  assert.equal(built.customer, 'Ana');
  assert.equal(built.request, 'Por favor los zócalos del pasillo.');
  assert.deepEqual(built.repairs, brief.repairs);
  const lines = Object.fromEntries(built.household.map((l) => [l.label, l.value]));
  assert.deepEqual(lines, {
    'Cuándo': 'La semana que viene, por la mañana',
    'Niños en casa': 'Sí',
    'Mascotas': 'Perro',
    'Cada cuánto se limpia': 'Cada dos semanas',
    'Productos': 'Ecológicos',
    'Aspiradora y trapeador': 'Hay que llevarlos',
    'Habla': 'Español',
  });
});

test('an analysis from before the brief existed still makes a report', () => {
  const { built } = report(undefined, { withBrief: false });
  assert.equal(built.customer, undefined);
  assert.equal(built.request, undefined);
  assert.deepEqual(built.household, []);
  assert.deepEqual(built.repairs, []);
  assert.ok(built.rooms.length === 3);
});

test('the brief is checked field by field: one bad field drops that field, not the brief', () => {
  assert.equal(coerceBrief(undefined), undefined);
  assert.equal(coerceBrief('Ana'), undefined);
  assert.equal(coerceBrief([]), undefined);
  assert.equal(coerceBrief({ nothing: true }), undefined);

  const coerced = coerceBrief({
    name: `  ${'A'.repeat(80)}  `,
    request: 'Línea uno\n\n\n\nLínea dos\u0007',
    visit: { when: 'tomorrow', timeOfDay: 'morning', kids: 'yes', pets: 'dragon', frequency: 'weekly', date: '2026-12-10' },
    repairs: [
      { place: 'Cocina', items: ['gabinete o cajón roto', 'the owners seem careless'] },
      { place: 'Baño', items: ['nothing known'] },
    ],
    lang: 'fr',
    extra: 'ignored',
  });
  assert.equal(coerced?.name?.length, 60);
  assert.equal(coerced?.request, 'Línea uno\n\nLínea dos');
  // Unknown values are dropped, known ones kept; a date only rides with when: 'date'.
  assert.deepEqual(coerced?.visit, { timeOfDay: 'morning', frequency: 'weekly' });
  // Repairs name the damage table's labels only: no free text gets through.
  assert.deepEqual(coerced?.repairs, [{ place: 'Cocina', items: ['gabinete o cajón roto'] }]);
  assert.equal(coerced?.lang, undefined);
  assert.ok(!('extra' in (coerced ?? {})));
});

test('a team link opens its own report, until it expires, and nothing else', () => {
  const saved = { secret: process.env.AUTH_SECRET, env: process.env.NODE_ENV };
  const env = process.env as Record<string, string | undefined>;
  try {
    env.AUTH_SECRET = 'test-secret-for-report-links-0123456789';
    const now = Date.UTC(2026, 11, 2);
    const token = reportToken('vis_abc', now)!;
    assert.ok(token);
    assert.equal(verifyReportToken('vis_abc', token, now), true);
    assert.equal(verifyReportToken('vis_abc', token, now + 29 * 86_400_000), true);
    assert.equal(verifyReportToken('vis_abc', token, now + 31 * 86_400_000), false, 'expired');
    assert.equal(verifyReportToken('vis_abd', token, now), false, 'another report');

    const [stamp, mac] = token.split('.');
    const flipped = mac.slice(0, 10) + (mac[10] === 'A' ? 'B' : 'A') + mac.slice(11);
    assert.equal(verifyReportToken('vis_abc', `${stamp}.${flipped}`, now), false, 'tampered signature');
    const later = (parseInt(stamp, 36) + 86_400 * 365).toString(36);
    assert.equal(verifyReportToken('vis_abc', `${later}.${mac}`, now), false, 'stretched expiry');
    for (const junk of ['', 'abc', 'a.b.c', `${stamp}.`, '.x', 'x'.repeat(500)]) {
      assert.equal(verifyReportToken('vis_abc', junk, now), false, `junk: ${junk.slice(0, 12)}`);
    }
    assert.equal(verifyReportToken('vis_abc', undefined, now), false);

    env.AUTH_SECRET = 'a-different-secret-rotates-every-link-0';
    assert.equal(verifyReportToken('vis_abc', token, now), false, 'rotating the secret revokes the link');

    // In production without a secret there are no links, rather than links
    // signed with a key anyone can read in the repository.
    delete env.AUTH_SECRET;
    env.NODE_ENV = 'production';
    assert.equal(reportToken('vis_abc', now), null);
    assert.equal(verifyReportToken('vis_abc', token, now), false);

    assert.equal(reportPath('vis_abc', 'x.y'), '/informe/vis_abc?t=x.y');
    assert.equal(reportPath('vis_abc'), '/informe/vis_abc');
  } finally {
    if (saved.secret === undefined) delete env.AUTH_SECRET;
    else env.AUTH_SECRET = saved.secret;
    env.NODE_ENV = saved.env;
  }
});

test('the brief is stored with the analysis and never reaches the model, the price or the browser', async () => {
  delete process.env.OPENAI_API_KEY;
  delete process.env.DATABASE_URL;
  const { POST } = await import('../app/api/vision/analyze/route');
  const { getVisionAnalysis } = await import('../lib/data');
  const { heuristicAnalyzer } = await import('../lib/vision/analyzer');

  const seen: unknown[] = [];
  const original = heuristicAnalyzer.analyze;
  (heuristicAnalyzer as { analyze: typeof original }).analyze = async (input) => {
    seen.push(input);
    return original(input);
  };
  try {
    const frame = jpeg(512, 384);
    const res = await POST(
      new Request('http://localhost/api/vision/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          frames: [frame, frame, frame, frame],
          serviceSlug: 'house-cleaning',
          focus: 'la ducha',
          brief: { ...brief, name: 'Zuleima Brieftest', request: 'Texto-del-brief-único' },
        }),
      }),
    );
    const text = await res.text();
    assert.equal(res.status, 200, text);
    assert.doesNotMatch(text, /Zuleima|Texto-del-brief|brief/, 'not in the network tab');

    assert.equal(seen.length, 1);
    assert.doesNotMatch(JSON.stringify(seen[0]), /Zuleima|Texto-del-brief|biweekly|dog/, 'the model never sees it');

    const { id } = JSON.parse(text) as { id: string };
    const stored = await getVisionAnalysis(id);
    assert.equal(stored?.brief?.name, 'Zuleima Brieftest');
    assert.equal(stored?.brief?.visit?.pets, 'dog');
    assert.equal((stored?.analysis as unknown as Record<string, unknown>)?.brief, undefined, 'split off the analysis');
  } finally {
    (heuristicAnalyzer as { analyze: typeof original }).analyze = original;
  }
});
