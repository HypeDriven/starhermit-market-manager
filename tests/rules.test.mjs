// Node test runner: rules engine, determinism, replay, content validation.
// Run: node tests/rules.test.mjs

import {
  createGame, step, applyCommand, legalActions, validateCommand, computeScore,
  serialize, deserialize, stateHash, verifyReplay, COMMANDS, PHASE, isTerminal, restockCost, supplierQuote,
} from '../src/rules.js';
import {
  journeyStages, tutorialStages, challengeStages, practiceConfig, dailyConfig, marketDayConfig,
  validateAll, autoPlay, THEMES, CONTENT_VERSION,
} from '../src/content.js';
import { createSession, resumeSession, recordResult } from '../src/session.js';

let passed = 0;
let failed = 0;
const failures = [];

function ok(cond, name) {
  if (cond) { passed++; }
  else { failed++; failures.push(name); console.error('FAIL:', name); }
}
function eq(a, b, name) { ok(a === b, `${name} (expected ${b}, got ${a})`); }
function section(name) { console.log('\n== ' + name); }

const stage1 = journeyStages()[0];

function freshState() { return createGame(stage1); }

// ---------------------------------------------------------------------------
section('construction & serialization');
{
  const s = freshState();
  eq(s.tick, 0, 'initial tick');
  eq(s.phase, PHASE.ACTIVE, 'initial phase');
  eq(s.money, stage1.startingMoney, 'starting money');
  ok(s.displays.length > 0, 'has displays');
  ok(s.checkouts.length > 0, 'has checkouts');
  ok(s.entrance, 'has entrance');

  const json = serialize(s);
  const s2 = deserialize(json);
  eq(stateHash(s), stateHash(s2), 'serialize/deserialize round-trip hash');
  ok(serialize(s) === serialize(s2), 'round-trip stable equality');
}

// ---------------------------------------------------------------------------
section('legal actions & invalid reasons');
{
  const s = freshState();
  s.displays[0].stock = 0; // shelves start full; make room so restock is legal
  const legal = legalActions(s);
  ok(legal.some((a) => a.type === COMMANDS.RESTOCK), 'restock is legal with shelf space');

  const d = s.displays[0];
  eq(validateCommand(s, { type: COMMANDS.RESTOCK, displayId: 'nope' }).reason, 'no-such-display', 'restock unknown display');
  eq(validateCommand(s, { type: COMMANDS.SERVE, checkoutId: s.checkouts[0].id }).reason, 'queue-empty', 'serve empty queue');
  eq(validateCommand(s, { type: COMMANDS.HIRE, role: 'stocker' }).reason, 'not-allowed', 'hire disabled in stage 1');
  eq(validateCommand(s, { type: 'frobnicate' }).reason, 'unknown-command', 'unknown command type');
  eq(validateCommand(s, null).reason, 'malformed-command', 'malformed command');

  // fill a display then restock must be display-full
  const full = structuredClone(s);
  full.displays[0].stock = full.displays[0].capacity;
  eq(validateCommand(full, { type: COMMANDS.RESTOCK, displayId: d.id }).reason, 'display-full', 'restock full display');

  // empty money
  const poor = structuredClone(s);
  poor.money = 0;
  poor.displays[0].stock = 0;
  eq(validateCommand(poor, { type: COMMANDS.RESTOCK, displayId: d.id }).reason, 'not-enough-money', 'restock without money');
}

// ---------------------------------------------------------------------------
section('command application & economy');
{
  let s = freshState();
  const d = s.displays[0];
  s = structuredClone(s);
  // take stock below capacity so restock is legal
  const before = s.money;
  const disp = s.displays[0];
  disp.stock = 0;
  const cost = restockCost(disp);
  const res = applyCommand(s, { id: 'cmd-1', type: COMMANDS.RESTOCK, displayId: d.id, tick: 0 });
  ok(res.ok, 'restock applies');
  eq(res.state.money, before - cost, 'restock deducts cost');
  eq(res.state.displays[0].stock, res.state.displays[0].capacity, 'restock fills display');
  eq(res.state.commandCount, 1, 'command counted');

  // duplicate id is idempotent
  const dup = applyCommand(res.state, { id: 'cmd-1', type: COMMANDS.RESTOCK, displayId: d.id, tick: 0 });
  ok(dup.duplicate, 'duplicate id flagged');
  eq(dup.state.money, res.state.money, 'duplicate does not re-charge');
  eq(dup.state.invalidCount, 0, 'duplicate not counted invalid');

  // invalid command increments invalidCount only
  const bad = applyCommand(res.state, { id: 'cmd-2', type: COMMANDS.RESTOCK, displayId: d.id, tick: 0 });
  ok(!bad.ok, 'invalid restock rejected');
  eq(bad.reason, 'display-full', 'invalid reason preserved');
  eq(bad.state.invalidCount, 1, 'invalid counted');
  eq(bad.state.money, res.state.money, 'invalid does not change money');
}

// ---------------------------------------------------------------------------
section('simulation: customers, queues, serving');
{
  let s = freshState();
  let sawSpawn = false;
  let sawTake = false;
  for (let i = 0; i < 120 && s.phase === PHASE.ACTIVE; i++) {
    s = step(s);
    const ev = s.lastEvents || [];
    if (ev.some((e) => e.kind === 'spawn')) sawSpawn = true;
    if (ev.some((e) => e.kind === 'take')) sawTake = true;
  }
  ok(sawSpawn, 'customers spawn');
  ok(sawTake, 'customers take goods');
  ok(s.stats.spawned > 0, 'spawn stats tracked');

  // serve whoever queues
  let served = 0;
  for (let i = 0; i < 400 && s.phase === PHASE.ACTIVE; i++) {
    for (const c of s.checkouts) {
      if (c.queue.length) {
        const r = applyCommand(s, { id: `srv-${i}-${c.id}`, type: COMMANDS.SERVE, checkoutId: c.id, tick: s.tick });
        if (r.ok) { s = r.state; served++; }
      }
    }
    s = step(s);
  }
  ok(served > 0, 'manual serving works');
  ok(s.stats.revenue > 0, 'revenue earned');
  ok(s.money > stage1.startingMoney - 999, 'money tracked');
}

// ---------------------------------------------------------------------------
section('terminal states & scoring');
{
  const run = autoPlay(stage1);
  eq(run.state.phase, PHASE.WON, 'stage 1 auto-play wins');
  eq(run.state.terminalReason, 'goal-complete', 'terminal reason goal-complete');
  const score = computeScore(run.state);
  ok(score.total > 0, 'score total positive');
  ok(score.components.guests === run.state.stats.served * 100, 'guests component');
  eq(score.tiebreak.goalComplete, 1, 'tiebreak goal complete');

  // a hopeless setup must lose at maxTicks
  const hopeless = structuredClone(stage1);
  hopeless.goals = { serve: 99999 };
  hopeless.maxTicks = 40;
  const run2 = autoPlay(hopeless);
  eq(run2.state.phase, PHASE.LOST, 'impossible goal loses');
  eq(run2.state.terminalReason, 'shift-ended', 'terminal reason shift-ended');

  // stepping a terminal state is a no-op
  const t1 = run.state;
  const t2 = step(t1);
  eq(stateHash(t1), stateHash(t2), 'terminal state frozen');
}

// ---------------------------------------------------------------------------
section('determinism & replay');
{
  function scriptedRun(seedOffset) {
    let s = createGame({ ...stage1, seed: stage1.seed + seedOffset });
    const hashes = [{ tick: 0, hash: stateHash(s) }];
    const commands = [];
    for (let i = 0; i < 250 && !isTerminal(s); i++) {
      // record arrival hash (pre-command) for this tick
      if (s.tick % 25 === 0 && !hashes.some((h) => h.tick === s.tick)) {
        hashes.push({ tick: s.tick, hash: stateHash(s) });
      }
      const legal = legalActions(s);
      const serve = legal.find((a) => a.type === COMMANDS.SERVE);
      const restock = legal.find((a) => a.type === COMMANDS.RESTOCK);
      const pick = serve || (i % 3 === 0 ? restock : null);
      if (pick) {
        const cmd = { ...pick, id: 'r' + i, tick: s.tick };
        commands.push(cmd);
        s = applyCommand(s, cmd).state;
      }
      if (!isTerminal(s)) s = step(s);
    }
    return { state: s, commands, hashes };
  }

  const a = scriptedRun(0);
  const b = scriptedRun(0);
  eq(stateHash(a.state), stateHash(b.state), 'same seed + commands => identical hash');

  const c = scriptedRun(77);
  ok(stateHash(a.state) !== stateHash(c.state), 'different seed diverges');

  const envelope = {
    schemaVersion: 1, buildVersion: 1, contentVersion: CONTENT_VERSION,
    seed: stage1.seed, config: stage1, initialHash: null,
    commands: a.commands, hashes: a.hashes,
    finalHash: stateHash(a.state),
    result: { phase: a.state.phase, total: computeScore(a.state).total },
  };
  const v = verifyReplay(envelope);
  ok(v.ok, 'replay verifies: ' + v.failures.join('; '));

  const tampered = structuredClone(envelope);
  tampered.commands = tampered.commands.slice(1);
  const v2 = verifyReplay(tampered);
  ok(!v2.ok, 'tampered replay rejected');
}

// ---------------------------------------------------------------------------
section('fuzz: malformed commands never hang or corrupt');
{
  let s = freshState();
  const junk = [
    undefined, null, 42, 'restock', {}, { type: 5 }, { type: 'restock' },
    { type: 'restock', displayId: {} }, { type: 'serve' }, { type: 'hire', role: [1] },
    { type: 'upgrade', targetKind: 'x', targetId: NaN }, { type: 'unlock', deptId: '' },
    { type: 'restock', displayId: 'd1'.repeat(500) },
  ];
  for (let i = 0; i < junk.length; i++) {
    const r = applyCommand(s, { ...(typeof junk[i] === 'object' && junk[i] ? junk[i] : { junk: true }), id: 'fz' + i, tick: 0 });
    s = r.state;
    ok(Number.isFinite(s.money), 'money stays finite after junk #' + i);
  }
  for (let i = 0; i < 300; i++) {
    s = step(s);
    if (!Number.isFinite(s.money) || !Number.isFinite(s.tick)) { ok(false, 'finite state during fuzz ticks'); break; }
  }
  ok(true, 'fuzz ticks completed');
}

// ---------------------------------------------------------------------------
section('content validation (all stages solvable by greedy bot)');
{
  const report = validateAll();
  const bad = report.filter((r) => !r.ok);
  for (const r of bad) console.error('  invalid:', r.id, r.problems.join('; '));
  eq(bad.length, 0, `all ${report.length} configs validate and are winnable`);
  ok(journeyStages().length >= 40, 'at least 40 journey stages');
  eq(tutorialStages().length, 4, 'tutorial lessons present');
  ok(challengeStages().length >= 5, 'challenge stages present');
  eq(THEMES.length, 5, 'five themes');
}

// ---------------------------------------------------------------------------
section('move limit & challenge rules');
{
  const ch = challengeStages().find((c) => c.moveLimit);
  let s = createGame(ch);
  s.commandCount = ch.moveLimit; // simulate having spent every move
  eq(validateCommand(s, { type: COMMANDS.RESTOCK, displayId: s.displays[0].id }).reason, 'no-moves-left', 'commands blocked after limit');
}

// ---------------------------------------------------------------------------
section('daily determinism');
{
  const d1 = dailyConfig('2026-08-19');
  const d2 = dailyConfig('2026-08-19');
  const d3 = dailyConfig('2026-08-20');
  eq(JSON.stringify(d1), JSON.stringify(d2), 'same day => same config');
  ok(d1.seed !== d3.seed, 'different day => different seed');
}

// ---------------------------------------------------------------------------
section('session: snapshot resume rebuilds deterministically');
{
  const config = journeyStages()[1];
  const s1 = createSession({ config, mode: 'journey' });
  let n = 0;
  while (!s1.isOver && s1.state.tick < 40) {
    if (n % 3 === 0) {
      const legal = s1.legalActions();
      const act = legal.find((a) => a.type === COMMANDS.SERVE) || legal[0];
      if (act) {
        const { label, ...cmd } = act;
        s1.issue(cmd);
      }
    }
    n++;
    if (!s1.isOver) s1.stepTick();
  }
  ok(s1.state.tick > 10, 'resume test session advanced (tick=' + s1.state.tick + ')');
  ok(s1.commands.length > 0, 'resume test session issued commands');
  const s2 = resumeSession(s1.snapshot(), config);
  eq(stateHash(s2.state), stateHash(s1.state), 'resumeSession rebuilds identical state hash');
  eq(computeScore(s2.state).total, computeScore(s1.state).total, 'resumeSession score matches');
  eq(s2.commands.length, s1.commands.length, 'resumeSession command log length matches');
}

// ---------------------------------------------------------------------------
section('achievements: full-house requires every department type');
{
  const freshProgress = () => ({
    journey: {}, challenges: {}, daily: {}, tutorialsDone: [],
    achievements: {}, guestsServedTotal: 0, winStreak: 0, bestStreak: 0,
  });

  // a single-department stage is "all unlocked" from the first tick — that
  // must not count as a full house
  const small = createGame(stage1);
  small.phase = PHASE.WON;
  const p1 = freshProgress();
  recordResult(p1, { state: small, config: stage1 });
  ok(!p1.achievements['full-house'], 'full-house not granted on a one-department stage');

  // five departments, all open → granted
  const big = journeyStages().find((s) => s.departments.length >= 5);
  ok(big, 'a five-department journey stage exists');
  const bigState = createGame(big);
  for (const d of bigState.departments) d.unlocked = true;
  bigState.phase = PHASE.WON;
  const p2 = freshProgress();
  recordResult(p2, { state: bigState, config: big });
  ok(p2.achievements['full-house'], 'full-house granted when all five departments are open');
}

// ---------------------------------------------------------------------------
section('Market Day: pricing, wholesale reserves and cold storage');
{
  const config = marketDayConfig();
  const session = createSession({ config, mode: 'market' });
  const original = session.state.displays[0];
  const shelfCommand = (type, displayId = original.id) => ({ type, displayId });
  const setPrice = (price) => session.issue({ ...shelfCommand('set-price'), price });
  ok(setPrice(original.price - 2).ok, 'choose the value price');
  eq(session.state.displays[0].price, original.price - 2, 'the selected price applies');
  eq(session.explain({ ...shelfCommand('set-price'), price: 100 }).reason, 'invalid-price', 'reject an unsupported price');
  const opening = supplierQuote(session.state, original);
  ok(opening.special, 'the bakery starts on special');
  ok(session.issue(shelfCommand('buy-stock')).ok, 'place a wholesale order');
  eq(session.state.departments[0].reserve, 6, 'wholesale stock enters reserves');
  eq(session.state.money, config.startingMoney - opening.unit * opening.units, 'charge the advertised wholesale cost');

  const cold = session.state.displays.find((display) => display.cold);
  ok(session.issue(shelfCommand('toggle-cold', cold.id)).ok, 'open the cold door');
  for (let i = 0; i < 12; i++) session.stepTick();
  eq(session.state.market.spoiled, 1, 'leaving the door open spoils stock');
  ok(session.issue(shelfCommand('restock', cold.id)).ok, 'refill the open fridge');
  ok(session.issue(shelfCommand('toggle-cold', cold.id)).ok, 'close the cold door');
  while (session.state.tick < 36) session.stepTick();
  eq(session.state.market.spoiled, 1, 'closing the door stops spoilage');
  ok(supplierQuote(session.state, original).unit > opening.unit, 'opening discount expires during the shift');
  ok(session.state.market.spill, 'a spill appears during play');
  ok(session.issue({ type: 'clean-floor' }).ok, 'clean the entrance');
  eq(session.state.market.spill, null, 'spill cleared');
}
section('Market Day: prep, hires, security, floor plans and the skills board');
{
  const config = marketDayConfig();
  const session = createSession({ config, mode: 'market' });
  const first = session.state.displays[0];
  ok(session.issue({ type: 'install-camera', displayId: first.id }).ok, 'install a department camera');
  ok(session.issue({ type: 'buy-dough' }).ok, 'buy bakery ingredients');
  ok(session.issue({ type: 'bake-rolls' }).ok, 'start a bakery batch');
  eq(session.state.market.dough, 0, 'baking consumes the purchased dough');
  while (session.state.tick < 12) session.stepTick();
  eq(session.state.departments[0].reserve, 4, 'baked goods enter bakery reserve');
  ok(session.issue({ type: 'hire-market', role: 'keeper' }).ok, 'hire the storage clerk');
  ok(session.state.market.team.keeper, 'new hire stays on the staff roster');
  const protectedState = createGame(config);
  protectedState.tick = 32;
  protectedState.departments[0].camera = true;
  const after = step(protectedState);
  eq(after.market.recovered, 1, 'camera recovers missing stock');
  eq(after.displays[0].stock, first.stock, 'recovered stock stays on its shelf');

  const wide = createGame(marketDayConfig({ wideAisles: true, stockroomLanes: true }));
  ok(wide.displays.some((d, i) => d.y !== session.state.displays[i].y), 'moving aisles changes shelf positions');
  ok(wide.checkouts.every((c, i) => c.y !== session.state.checkouts[i].y), 'moving checkouts changes queue positions');
  const trained = createGame(marketDayConfig({ floral: true, trained: true }));
  ok(trained.displays.some((d) => d.deptId.startsWith('floral-')), 'the skill unlock adds flower shelves');
  eq(trained.config.staffEvery.cashier, 3, 'training accelerates cashiers');
}

section('Market Day: complete a shift and replay it');
{
  const config = marketDayConfig();
  const session = createSession({ config, mode: 'market' });
  const events = [];
  const issue = (cmd) => {
    const result = session.issue(cmd);
    ok(result.ok, `Market Day accepts ${cmd.type}`);
    events.push(...result.events);
  };
  while (!session.isOver) {
    const state = session.state;
    const order = state.market.order;
    if (state.market.spill) issue({ type: 'clean-floor' });
    if (order?.phase === 'waiting' && state.market.delivered === 0) {
      for (const line of order.lines) {
        const d = session.state.displays.find((display) => display.deptId === line.deptId);
        const dept = session.state.departments.find((department) => department.id === line.deptId);
        const cmd = { type: 'buy-stock', displayId: d.id };
        if (dept.reserve < line.units && session.explain(cmd).ok) issue(cmd);
      }
      if (session.explain({ type: 'pack-order' }).ok) issue({ type: 'pack-order' });
    }
    if (session.state.market.order?.phase === 'packed') issue({ type: 'dispatch-order' });
    for (const lane of state.checkouts) {
      const cmd = { type: 'serve', checkoutId: lane.id };
      if (session.explain(cmd).ok) issue(cmd);
    }
    for (const d of state.displays) {
      if (d.stock !== 0) continue;
      if (d.cold && d.doorSince === null) issue({ type: 'toggle-cold', displayId: d.id });
      const cmd = { type: 'restock', displayId: d.id };
      if (session.explain(cmd).ok) issue(cmd);
      if (d.cold) issue({ type: 'toggle-cold', displayId: d.id });
    }
    events.push(...session.stepTick());
  }
  eq(session.state.tick, config.maxTicks, 'Market Day runs to closing');
  eq(session.state.phase, PHASE.WON, 'the two Market Day goals are achievable');
  eq(session.state.market.delivered, 1, 'dispatch and deliver an order');
  const progress = { journey: {}, challenges: {}, daily: {}, achievements: {}, guestsServedTotal: 0, winStreak: 0, bestStreak: 0 };
  recordResult(progress, session);
  ok(progress.market.delivered && progress.market.guests >= 16, 'results fill both skill milestones');
  ok(session.state.market.missed > 0, 'unfilled orders expire');
  ok(events.some((event) => event.kind === 'card-start'), 'card payments use an authorization step');
  for (const payment of ['cash', 'card']) {
    ok(events.some((event) => event.kind === 'served' && event.payment === payment), `${payment} guests paid at checkout`);
  }
  const rebuilt = resumeSession(session.snapshot(), config);
  eq(stateHash(rebuilt.state), stateHash(session.state), 'Market Day replays through closing');
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.error('Failures:', failures); process.exit(1); }
