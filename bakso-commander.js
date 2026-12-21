// Bakso Commander — battle.training Armor controller (Season 3)
// Original controller by nukumizu for Tegoons. Draft:
// Two MBTs (staggered standoff fire support) + two scouts (flank capture + screen/anti-air).
// Key ideas vs the starter: BFS flow-fields per objective (building-safe on city maps),
// role-based objective assignment, focus fire on the weakest visible target with target
// leading, friendly-fire lane checks, halt-to-fire for the MBT (zero dispersion),
// MBT ammo discipline, and kiting for the scout.

const FP = 65536;
const FULL = 4096;

let rules, map, side, fields = [], objectives0 = [], spawn = [0, 0];
let lastSmokeTick = -999, mineDropped = {};

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) {
  return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1);
}
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function tilePassable(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return false;
  return (rules.terrainSpeed[map.terrain[ty * map.width + tx]] ?? 0) > 0;
}
function passableAt(x, y) { return tilePassable(Math.floor(x / FP), Math.floor(y / FP)); }

// BFS distance field from an objective tile over passable terrain.
function buildField(ox, oy) {
  const W = map.width, H = map.height;
  const field = new Int32Array(W * H).fill(-1);
  const queue = new Int32Array(W * H);
  let head = 0, tail = 0;
  const sx = Math.max(0, Math.min(W - 1, Math.floor(ox / FP)));
  const sy = Math.max(0, Math.min(H - 1, Math.floor(oy / FP)));
  // seed the objective tile plus any passable neighbours (objective may sit on a ford/hill)
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    const x = sx + dx, y = sy + dy;
    if (tilePassable(x, y) && field[y * W + x] < 0) { field[y * W + x] = 0; queue[tail++] = y * W + x; }
  }
  while (head < tail) {
    const cur = queue[head++];
    const cx = cur % W, cy = (cur / W) | 0, d = field[cur] + 1;
    if (cx > 0 && field[cur - 1] < 0 && tilePassable(cx - 1, cy)) { field[cur - 1] = d; queue[tail++] = cur - 1; }
    if (cx < W - 1 && field[cur + 1] < 0 && tilePassable(cx + 1, cy)) { field[cur + 1] = d; queue[tail++] = cur + 1; }
    if (cy > 0 && field[cur - W] < 0 && tilePassable(cx, cy - 1)) { field[cur - W] = d; queue[tail++] = cur - W; }
    if (cy < H - 1 && field[cur + W] < 0 && tilePassable(cx, cy + 1)) { field[cur + W] = d; queue[tail++] = cur + W; }
  }
  return field;
}

// Steer unit toward a goal. If a flow-field is given, follow its gradient (building-safe);
// otherwise steer directly with an obstacle fan.
function moveToward(order, u, spec, goalX, goalY, field, speedFrac) {
  let want = angleTo(u.x, u.y, goalX, goalY);
  if (field) {
    const W = map.width;
    const ux = Math.floor(u.x / FP), uy = Math.floor(u.y / FP);
    let bestScore = Infinity, bestX = null, bestY = null;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      if (!dx && !dy) continue;
      const tx = ux + dx, ty = uy + dy;
      if (!tilePassable(tx, ty)) continue;
      // no corner cutting through buildings on diagonal steps
      if (dx && dy && (!tilePassable(ux + Math.sign(dx), uy) || !tilePassable(ux, uy + Math.sign(dy)))) continue;
      const d = field[ty * W + tx];
      if (d < 0) continue;
      const score = d + Math.hypot(dx, dy) * 0.01;
      if (score < bestScore) { bestScore = score; bestX = tx; bestY = ty; }
    }
    if (bestX !== null) want = angleTo(u.x, u.y, bestX * FP + FP / 2, bestY * FP + FP / 2);
  } else {
    const offsets = [0, 256, -256, 512, -512, 768, -768, 1024, -1024];
    for (const off of offsets) {
      const a = (want + off) & (FULL - 1);
      const rad = (a / FULL) * 2 * Math.PI;
      if (passableAt(u.x + Math.cos(rad) * FP * 1.6, u.y + Math.sin(rad) * FP * 1.6)) { want = a; break; }
    }
  }
  const d = angDiff(u.heading, want);
  order.steer = Math.max(-FP, Math.min(FP, Math.round((d / Math.max(1, spec.turnRate)) * FP)));
  order.throttle = Math.round(FP * (speedFrac ?? 1) * (Math.abs(d) > 768 ? 0.25 : Math.abs(d) > 384 ? 0.6 : 1));
  if (u.blocked) { order.throttle = -FP; order.steer = FP; }
}

// Is a friendly hull sitting in the firing lane between (x,y) and the target?
function laneBlocked(u, tx, ty, allies) {
  const dx = tx - u.x, dy = ty - u.y;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return false;
  for (const a of allies) {
    if (a.id === u.id || !a.alive) continue;
    const t = ((a.x - u.x) * dx + (a.y - u.y) * dy) / len2;
    if (t < 0.08 || t > 0.92) continue;
    const px = u.x + dx * t, py = u.y + dy * t;
    if (dist(a.x, a.y, px, py) < FP * 1.3) return true;
  }
  return false;
}

const THREAT = { mbt: 1.0, missile: 0.9, artillery: 0.85, apc: 0.55, engineer: 0.4, scout: 0.35, drone: 0.3 };

// Focus-fire target for a unit: weakest + most threatening contact it can actually hurt.
function pickTarget(u, spec, contacts) {
  let best = null, bestScore = -Infinity, bestDist = Infinity;
  for (const c of contacts) {
    if (c.kind === "drone" && spec.gun && spec.gun.antiAir === false) continue;
    const d = dist(u.x, u.y, c.x, c.y);
    const range = spec.gun && spec.gun.maxRange ? spec.gun.maxRange : FP * 8;
    if (d > range * 1.6) continue;
    const score = (1 - c.hpFrac / FP) * 2.2 + (THREAT[c.kind] ?? 0.4) - (d / range) * 0.9;
    if (score > bestScore) { bestScore = score; best = c; bestDist = d; }
  }
  return best ? { c: best, d: bestDist } : null;
}

// Lead a moving contact by shell flight time.
function leadPoint(u, spec, c, d) {
  const shell = spec.gun && spec.gun.shellSpeed ? spec.gun.shellSpeed : FP * 2;
  const ticks = Math.min(30, d / Math.max(1, shell));
  const rad = (c.heading / FULL) * 2 * Math.PI;
  const vx = Math.cos(rad) * (c.speed || 0), vy = Math.sin(rad) * (c.speed || 0);
  return [Math.round(c.x + vx * ticks * 0.85), Math.round(c.y + vy * ticks * 0.85)];
}

globalThis.controller = {
  draft(h) {
    try { return draftImpl(h); } catch (e) { return undefined; }
  },
  hello(h) {
    try { helloImpl(h); } catch (e) { /* keep defaults; tick guards itself */ }
  },
  tick(o) {
    try { return tickImpl(o); } catch (e) {
      // Never crash a tick on unexpected server state: brake everything.
      return { units: (o.units || []).filter(u => u.alive).map(u => ({ id: u.id, throttle: 0 })) };
    }
  },
};

function draftImpl(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = ["mbt", "mbt", "scout", "scout"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
}

function helloImpl(h) {
    rules = h.rules; map = h.map; side = h.side;
    objectives0 = h.objectives || [];
    fields = objectives0.map(o => buildField(o.x, o.y));
    if (map.spawns && map.spawns[side]) spawn = [map.spawns[side][0] * FP, map.spawns[side][1] * FP];
    lastSmokeTick = -999; mineDropped = {};
}

function tickImpl(o) {
    const units = [];
    const objs = o.objectives || objectives0;
    const alive = o.units.filter(u => u.alive);
    const mbt = alive.find(u => u.kind === "mbt");

    // Objective assignment: APC takes the best point (centre only after it opens in s3),
    // scout takes the nearest flank, MBT supports the APC point from standoff range.
    const centreOpen = o.tick >= 500;
    let mainIdx = 0, mainScore = -Infinity;
    objs.forEach((ob, i) => {
      if (ob.owner === side && ob.state === "held" && ob.weight < 3) return;
      let s = ob.weight * 10;
      if (ob.weight >= 3 && !centreOpen) s -= 25; // flank first while centre is locked
      if (s > mainScore) { mainScore = s; mainIdx = i; }
    });

    const kindSeen = {};
    for (const u of o.units) {
      const roleIdx = kindSeen[u.kind] = (kindSeen[u.kind] || 0) + 1;
      if (!u.alive) continue;
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      const picked = pickTarget(u, spec, o.contacts);
      const target = picked ? picked.c : null;
      const td = picked ? picked.d : Infinity;

      // Dodge incoming artillery: sidestep perpendicular to the nearest impact point.
      let dodge = null;
      for (const inc of o.incoming || []) {
        if (dist(u.x, u.y, inc.x, inc.y) < FP * 3.5) { dodge = inc; break; }
      }

      if (dodge && o.canMove) {
        const away = angleTo(dodge.x, dodge.y, u.x, u.y);
        const rad = ((away + 1024) & (FULL - 1)) / FULL * 2 * Math.PI;
        moveToward(order, u, spec, u.x + Math.cos(rad) * FP * 6, u.y + Math.sin(rad) * FP * 6, null, 1);
      } else if (u.kind === "scout") {
        // Nearest flank objective; kite enemies at 11-15 tiles, never brawl.
        let idx = mainIdx, bd = Infinity;
        objs.forEach((ob, i) => {
          const d = dist(u.x, u.y, ob.x, ob.y) - ob.weight * FP * 4;
          if (d < bd) { bd = d; idx = i; }
        });
        const ob = objs[idx];
        if (roleIdx === 2 && mbt && (!target || td >= FP * 10)) {
          const mob = objs[mainIdx];
          const gx = mob ? (mbt.x + mob.x) / 2 : mbt.x, gy = mob ? (mbt.y + mob.y) / 2 : mbt.y;
          if (dist(u.x, u.y, gx, gy) > FP * 3 && o.canMove) moveToward(order, u, spec, gx, gy, null, 1);
        } else if (target && td < FP * 7) {
          const away = angleTo(target.x, target.y, u.x, u.y);
          const rad = (away / FULL) * 2 * Math.PI;
          moveToward(order, u, spec, u.x + Math.cos(rad) * FP * 8, u.y + Math.sin(rad) * FP * 8, null, 1);
        } else if (ob && dist(u.x, u.y, ob.x, ob.y) > FP * 2 && o.canMove) {
          moveToward(order, u, spec, ob.x, ob.y, fields[idx], 1);
        }
      } else if (u.kind === "apc") {
        const ob = objs[mainIdx];
        const onPoint = ob && dist(u.x, u.y, ob.x, ob.y) <= (ob.radius || FP * 3);
        if (ob && !onPoint && o.canMove) moveToward(order, u, spec, ob.x, ob.y, fields[mainIdx], 1);
        else if (target && td < FP * 7 && o.canMove) {
          const away = angleTo(target.x, target.y, u.x, u.y);
          const rad = (away / FULL) * 2 * Math.PI;
          moveToward(order, u, spec, u.x + Math.cos(rad) * FP * 5, u.y + Math.sin(rad) * FP * 5, null, 0.7);
        }
      } else if (u.kind === "mbt") {
        const ob = objs[mainIdx];
        const inFight = target && td <= spec.gun.maxRange * 0.95;
        if (inFight) {
          // Advance while reloading; halt only in the last half-second before firing
          // so the shot leaves with zero dispersion without giving up ground.
          if (td > FP * 13 && u.reload > 10 && o.canMove) {
            moveToward(order, u, spec, target.x, target.y, null, 0.85);
          } else if (td < FP * 9 && o.canMove) {
            const away = angleTo(target.x, target.y, u.x, u.y);
            const rad = (away / FULL) * 2 * Math.PI;
            moveToward(order, u, spec, u.x + Math.cos(rad) * FP * 6, u.y + Math.sin(rad) * FP * 6, null, 0.6);
          }
        } else if (ob && o.canMove) {
          // Standoff: stop short of the point so the APC captures and we cover it.
          if (dist(u.x, u.y, ob.x, ob.y) > FP * (roleIdx === 2 ? 9 : 6)) moveToward(order, u, spec, ob.x, ob.y, fields[mainIdx], 1);
        }
      } else if (u.kind === "engineer") {
        const anchor = mbt || alive[0];
        const ob = objs[mainIdx];
        // Mine the main objective approach once we arrive and it is quiet.
        if (ob && !mineDropped[u.id] && dist(u.x, u.y, ob.x, ob.y) < FP * 5 &&
            (!target || td > FP * 14) && u.charges && u.charges.mine > 0) {
          order.ability = "mine";
          mineDropped[u.id] = true;
        }
        // Smoke to break contact when hurt and an enemy is close.
        if (target && td < FP * 13 && u.hp < u.maxHp * 0.55 &&
            u.charges && u.charges.smoke > 0 && o.tick - lastSmokeTick > 300) {
          order.ability = "smoke";
          lastSmokeTick = o.tick;
        }
        if (anchor && dist(u.x, u.y, anchor.x, anchor.y) > FP * 6 && o.canMove) {
          moveToward(order, u, spec, anchor.x, anchor.y, null, 1);
        } else if (ob && dist(u.x, u.y, ob.x, ob.y) > FP * 6 && o.canMove) {
          moveToward(order, u, spec, ob.x, ob.y, fields[mainIdx], 0.9);
        }
      }

      // Weapons
      if (target && spec.gun) {
        if (spec.gun.mode === "direct") {
          const [lx, ly] = leadPoint(u, spec, target, td);
          order.aimAt = [lx, ly];
          const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, lx, ly))) <= spec.gun.aimTolerance;
          let mayFire = u.reload === 0 && aimed && td <= spec.gun.maxRange && !laneBlocked(u, lx, ly, alive);
          if (u.kind === "mbt") {
            // Ammo discipline (18 rounds in s3): no long-range potshots, save the last
            // rounds for targets we can finish.
            if (td > spec.gun.maxRange * 0.88 && target.hpFrac > FP * 0.5) mayFire = false;
            if (u.ammo >= 0 && u.ammo <= 4 && target.hpFrac > FP * 0.5 && target.kind !== "mbt") mayFire = false;
            if (u.ammo === 0) mayFire = false;
          }
          if (mayFire) order.fire = true;
        } else if (spec.gun.mode === "none" && spec.secondary) {
          if (u.reload2 === 0 && td <= spec.secondary.maxRange) order.fire = true;
        }
      }
      // Engineer MG fires straight ahead: only when roughly facing the target.
      if (u.kind === "engineer" && target && td <= FP * 8 && u.reload2 === 0 &&
          Math.abs(angDiff(u.heading, angleTo(u.x, u.y, target.x, target.y))) < 256) {
        order.fire = true;
      }

      units.push(order);
    }
    return { units };
}
