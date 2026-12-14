// Extra rules for Market Day. Classic shifts keep their original state and replays.
const OFFER_SIZE = 6;
const PERIOD = 36;
const SPOIL_TICKS = { fridge: 12, freezer: 18 };
const FLOOR_ISSUES = ['spill', 'trash', 'glass'];
const DELIVERY_TICKS = 8;
export const CAMERA_COST = 18;
export const DOUGH_COST = 4;
export const MARKET_ROLES = {
  keeper: { name: 'Inez', cost: 48 },
  clerk: { name: 'Leila', cost: 50 },
  technician: { name: 'Ren', cost: 54 },
};
const EXTRA_COMMANDS = new Set(['buy-dough', 'bake-rolls', 'install-camera', 'hire-market']);
export const isMarketCommand = (type) => EXTRA_COMMANDS.has(type);
const department = (state, id) => state.departments.find((d) => d.id === id);
export const reserveLimit = (state) => state.market.team.keeper ? 24 : 18;
const hasOrderStock = (state, order) => order.lines.every((line) => department(state, line.deptId).reserve >= line.units);

function packOrder(state, order) {
  for (const line of order.lines) department(state, line.deptId).reserve -= line.units;
  order.phase = 'packed';
}
const changeReputation = (market, delta) => { market.reputation = Math.max(-2, Math.min(3, market.reputation + delta)); };

export function startMarket(state, route) {
  state.market = {
    spoiled: 0, delivered: 0, missed: 0, order: null, spill: null, cleaned: 0, route,
    dough: 0, bakeAt: null, lost: 0, recovered: 0, reputation: 0,
    team: { keeper: false, clerk: false, technician: false },
  };
  for (const dept of state.departments) {
    dept.reserve = 0;
    dept.camera = false;
  }
  for (const d of state.displays) {
    d.referencePrice = d.price;
    d.cold = d.deptId.startsWith('dairy-') ? 'fridge' : d.deptId.startsWith('deli-') ? 'freezer' : null;
    if (d.cold) d.doorSince = null;
  }
}

export function supplierQuote(state, display) {
  const index = state.departments.findIndex((dept) => dept.id === display.deptId);
  const wave = (Math.floor(state.tick / PERIOD) + index) % 3;
  return {
    unit: Math.max(1, display.unitCost + [-1, 0, 2][wave]),
    units: OFFER_SIZE,
    ticks: PERIOD - state.tick % PERIOD,
    special: wave === 0,
  };
}

export function stockPurchase(state, display) {
  const dept = state.departments.find((d) => d.id === display.deptId);
  const units = Math.min(display.capacity - display.stock, dept.reserve);
  return { units, cost: (display.capacity - display.stock - units) * supplierQuote(state, display).unit };
}

function demandWeight(display, favorite) {
  return Math.max(1, 5 - 2 * (display.price - display.referencePrice)) * (display.deptId === favorite ? 4 : 1);
}

export function pickMarketDisplay(pool, rng, favorite) {
  let draw = rng.int(1, pool.reduce((sum, d) => sum + demandWeight(d, favorite), 0));
  for (const d of pool) {
    draw -= demandWeight(d, favorite);
    if (draw <= 0) return d;
  }
  return pool[pool.length - 1];
}

export function marketCommandReason(state, cmd, display) {
  const market = state.market;
  if (!market) return 'not-allowed';
  if (cmd.type === 'hire-market') {
    if (!Object.hasOwn(MARKET_ROLES, cmd.role)) return 'no-such-role';
    if (market.team[cmd.role]) return 'already-hired';
    return state.money >= MARKET_ROLES[cmd.role].cost ? null : 'not-enough-money';
  }
  if (cmd.type === 'buy-dough') {
    if (market.dough >= 3) return 'reserve-full';
    return state.money >= DOUGH_COST ? null : 'not-enough-money';
  }
  if (cmd.type === 'bake-rolls') {
    if (market.bakeAt !== null) return 'baking';
    if (!market.dough) return 'no-dough';
    return null;
  }
  if (cmd.type === 'clean-floor') return state.market.spill ? null : 'floor-clean';
  if (cmd.type === 'pack-order' || cmd.type === 'dispatch-order') {
    const order = state.market.order;
    if (!order) return 'no-order';
    if (cmd.type === 'dispatch-order') return order.phase === 'packed' ? null : 'order-not-packed';
    if (order.phase !== 'waiting') return 'order-in-progress';
    if (!hasOrderStock(state, order)) return 'order-stock';
    return null;
  }
  if (!display) return 'no-such-display';
  const dept = state.departments.find((d) => d.id === display.deptId);
  if (!dept.unlocked) return 'department-locked';
  if (cmd.type === 'set-price') {
    if (![display.referencePrice - 2, display.referencePrice, display.referencePrice + 2].includes(cmd.price)) return 'invalid-price';
    return display.price === cmd.price ? 'same-price' : null;
  }
  if (cmd.type === 'toggle-cold') return display.cold ? null : 'not-cold';
  if (cmd.type === 'install-camera') {
    if (dept.camera) return 'already-installed';
    return state.money >= CAMERA_COST ? null : 'not-enough-money';
  }
  const quote = supplierQuote(state, display);
  if (dept.reserve + quote.units > reserveLimit(state)) return 'reserve-full';
  return state.money >= quote.units * quote.unit ? null : 'not-enough-money';
}

export function applyMarketAction(state, cmd, display, events) {
  const market = state.market;
  if (cmd.type === 'hire-market') {
    market.team[cmd.role] = true;
    state.money -= MARKET_ROLES[cmd.role].cost;
  } else if (cmd.type === 'buy-dough') {
    market.dough += 1;
    state.money -= DOUGH_COST;
    state.stats.restockSpend += DOUGH_COST;
  } else if (cmd.type === 'bake-rolls') {
    market.dough -= 1;
    market.bakeAt = state.tick + 12;
  } else if (cmd.type === 'install-camera') {
    department(state, display.deptId).camera = true;
    state.money -= CAMERA_COST;
  } else if (cmd.type === 'clean-floor') {
    market.spill = null;
    market.cleaned += 1;
  } else if (cmd.type === 'pack-order') {
    packOrder(state, market.order);
  } else if (cmd.type === 'dispatch-order') {
    market.order.phase = 'out';
    market.order.departedAt = state.tick;
    market.order.arrival = state.tick + DELIVERY_TICKS;
  } else if (cmd.type === 'set-price') {
    display.price = cmd.price;
  } else if (cmd.type === 'toggle-cold') {
    display.doorSince = display.doorSince === null ? state.tick : null;
  } else {
    const quote = supplierQuote(state, display);
    const cost = quote.unit * quote.units;
    state.departments.find((d) => d.id === display.deptId).reserve += quote.units;
    state.money -= cost;
    state.stats.restockSpend += cost;
  }
  events.push({ kind: cmd.type, displayId: display?.id });
}

export function tickMarket(state, events) {
  const market = state.market;
  for (const d of state.displays) {
    if (!d.cold || d.doorSince === null) continue;
    const open = state.tick - d.doorSince;
    const spoilAt = SPOIL_TICKS[d.cold];
    if (market.team.technician && open >= spoilAt - 4) {
      d.doorSince = null;
      continue;
    }
    if (d.stock > 0 && open >= spoilAt && (open - spoilAt) % 4 === 0) {
      d.stock -= 1;
      market.spoiled += 1;
      events.push({ kind: 'spoiled', displayId: d.id });
    }
  }

  if (market.bakeAt !== null && state.tick >= market.bakeAt) {
    const bakery = state.departments.find((dept) => dept.id.startsWith('bakery-'));
    if (bakery.reserve + 4 <= reserveLimit(state)) {
      bakery.reserve += 4;
      market.bakeAt = null;
      events.push({ kind: 'rolls-ready' });
    }
  }
  if (state.tick % 51 === 33) {
    const stocked = state.displays.filter((d) => d.stock > 0);
    if (stocked.length) {
      const target = stocked[Math.floor(state.tick / 51) % stocked.length];
      if (department(state, target.deptId).camera) {
        market.recovered += 1;
        events.push({ kind: 'stock-recovered', displayId: target.id });
      } else {
        target.stock -= 1;
        market.lost += 1;
        events.push({ kind: 'stock-missing', displayId: target.id });
      }
    }
  }
  const order = market.order;
  if (order?.phase === 'waiting' && market.team.clerk && state.tick < order.deadline && hasOrderStock(state, order)) {
    packOrder(state, order);
    events.push({ kind: 'pack-order', by: 'clerk' });
  }
  if (order && order.phase === 'out' && state.tick >= order.arrival && state.tick <= order.deadline) {
    state.money += order.payout;
    market.delivered += 1;
    changeReputation(market, 1);
    market.order = null;
    events.push({ kind: 'delivered', amount: order.payout });
  } else if (order && state.tick >= order.deadline) {
    market.missed += 1;
    changeReputation(market, -1);
    market.order = null;
    events.push({ kind: 'order-expired' });
  }
  if (state.tick % 66 === 18 && !market.order && state.tick + 54 <= state.config.maxTicks) {
    const available = state.departments.filter((d) => d.unlocked);
    const start = Math.floor(state.tick / 66) % available.length;
    const lines = available.slice(start).concat(available.slice(0, start)).slice(0, 2)
      .map((dept, i) => ({ deptId: dept.id, units: i === 0 ? 3 : 2 }));
    market.order = { phase: 'waiting', lines, payout: 31, deadline: state.tick + 54 };
    events.push({ kind: 'order-arrived' });
  }
  if (state.tick % 48 === 24 && !market.spill) {
    const tile = state.entrance;
    const kind = FLOOR_ISSUES[Math.floor(state.tick / 48) % FLOOR_ISSUES.length];
    market.spill = { x: tile.x, y: tile.y, kind };
    events.push({ kind });
  }
}
