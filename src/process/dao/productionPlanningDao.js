// src/process/dao/productionPlanningDao.js
// -------------------------------------------------------------------
// Fase 2: planeacion MULTI-REFERENCIA del mes. Lee produccion_db.productionPlanning
// (plan por dia y por linea de ensamble), cruza cada referenceCode con el master del
// piloto (prototype.productStructures + pieceTimes + workforce + ausentismo) y, para
// cada dia con cantidad>0, agenda HACIA ATRAS (motor de Fase 1) para hallar cuando debe
// iniciar cada lote y si se puede cumplir. Ademas analiza la contencion de capacidad por
// nodo (carga del mes vs capacidad), y entrega datos listos para un Gantt.
// -------------------------------------------------------------------
const mongoose = require('mongoose');
const env = require('../../utils/config');
const { applogger } = require('../../utils/logger');
const productStructure = require('../model/productStructure');
const { computeCriticalPath, estimateMakespan } = require('../helpers/criticalPath');
const { phaseBackwardSchedule } = require('../helpers/scheduling');
const { phaseOf, PHASES } = require('../helpers/productionAreas');
const { enrichBomWithPieceTimes } = require('./productStructureDao');
const { getMachineCapacityMaps } = require('./machineDao');
const { getLaborCapacityMap } = require('./workforceDao');
const { getAvailabilityMap, getAbsenteeismSummaryDAO } = require('./absenteeismDao');
const {
    resolveCalendar, parseDateTime, formatDateTime, getDateTimeCO, subtractWorkingHours,
} = require('../../utils/dateTime');

const norm = (s) => String(s || '').trim().toUpperCase();

// Conexion cacheada a produccion_db (misma instancia; base distinta).
let prodConn = null;
const getProdConn = async () => {
    if (prodConn && prodConn.readyState === 1) return prodConn;
    const url = process.env.PROD_MONGO_URL || env.MONGO_URL.replace(/\/[^/]*$/, '/produccion_db');
    prodConn = await mongoose.createConnection(url).asPromise();
    return prodConn;
};

// Dias habiles (Lun-Sab) del mes.
const workingDaysInMonth = (mm, yyyy) => {
    const days = new Date(yyyy, mm, 0).getDate();
    let c = 0;
    for (let d = 1; d <= days; d++) { const wd = new Date(yyyy, mm - 1, d).getDay(); if (wd >= 1 && wd <= 6) c += 1; }
    return c;
};

// 'MM/YYYY' del mes anterior al de planeacion (para el ausentismo).
const prevMonthStr = (mm, yyyy) => {
    const d = new Date(yyyy, mm - 1, 1); d.setMonth(d.getMonth() - 1);
    return `${String(d.getMonth() + 1).padStart(2, '0')}/${d.getFullYear()}`;
};

// Lunes 00:00 de la semana de una fecha (semana laboral Lun-Sab).
const startOfWeek = (date) => {
    const d = new Date(date); const off = (d.getDay() + 6) % 7;
    d.setDate(d.getDate() - off); d.setHours(0, 0, 0, 0); return d;
};
const ddmm = (d) => `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}`;
const weekKeyOf = (date) => {
    const w = startOfWeek(date);
    return `${w.getFullYear()}-${String(w.getMonth() + 1).padStart(2, '0')}-${String(w.getDate()).padStart(2, '0')}`;
};
// Fases cuyas partes se cuentan en la sumatoria semanal (Crudo y Terminados/Acabados).
const PARTS_PHASES = new Set(['crudo', 'acabados']);

/**
 * Planeacion multi-referencia de un mes.
 * @param {object} input - { planningMonth, planningYear, assemblyLine?, useMachines, useWorkforce,
 *                           usePieceTimes, useAbsenteeism, scrap?, calendar?, now? }
 */
const planMonthDAO = async (input = {}) => {
    try {
        const planningMonth = Number(input.planningMonth);
        const planningYear = Number(input.planningYear);
        if (!planningMonth || !planningYear) {
            return { ok: false, msg: 'PLAN-01: Se requiere planningMonth y planningYear.' };
        }

        const cal = resolveCalendar(input.calendar);
        const hoursPerDay = cal.hoursPerDay;
        const workDays = workingDaysInMonth(planningMonth, planningYear);
        const scrap = Number(input.scrap) || 0;
        const now = parseDateTime(input.now || getDateTimeCO());
        const nowMs = now.getTime();

        // ---- Contexto de capacidad GLOBAL (igual para todas las referencias) ----
        const machineMaps = input.useMachines ? await getMachineCapacityMaps() : { capByCode: {}, availByCode: {} };
        const laborMap = input.useWorkforce ? await getLaborCapacityMap() : {};
        const absPeriodReq = prevMonthStr(planningMonth, planningYear);
        const absRes = input.useAbsenteeism ? await getAvailabilityMap(absPeriodReq) : { availability: {}, period: null };
        const absMap = absRes.availability;
        // Detalle de ausentismo por nodo (para observaciones: personas que no trabajan, extras...).
        const absDetail = {};
        if (input.useAbsenteeism && absRes.period) {
            const sum = await getAbsenteeismSummaryDAO(absRes.period);
            if (sum.ok && sum.msg && sum.msg.nodes) for (const nd of sum.msg.nodes) absDetail[norm(nd.warehouseCode)] = nd;
        }

        // Capacidad base + disponibilidad de un nodo desde los mapas globales (sin reparto).
        const baseOf = (code) => {
            const U = norm(code);
            const m = input.useMachines ? (machineMaps.capByCode[U] || 0) : 0;
            const l = input.useWorkforce ? (laborMap[U] || 0) : 0;
            const capBase = (m > 0 && l > 0) ? Math.min(m, l) : (m > 0 ? m : l);
            const binding = (m > 0 && l > 0) ? (m < l ? 'machine' : 'labor') : (m > 0 ? 'machine' : (l > 0 ? 'labor' : 'default'));
            const machineAv = machineMaps.availByCode[U];
            const laborAv = input.useAbsenteeism ? absMap[U] : undefined;
            const av = binding === 'machine' ? (machineAv != null ? machineAv : 1)
                : (laborAv != null ? laborAv : (machineAv != null ? machineAv : 1));
            return { capBase, binding, av };
        };

        // ---- Leer la planeacion del mes ----
        const conn = await getProdConn();
        const q = { planningMonth, planningYear };
        if (input.assemblyLine) q.assemblyLine = input.assemblyLine;
        const plans = await conn.collection('productionPlanning').find(q).toArray();

        // ---- Masters del piloto (prototype) por internalCode ----
        const codes = [...new Set(plans.map((p) => String(p.referenceCode || '').trim()).filter(Boolean))];
        const structs = await productStructure.find({ internalCode: { $in: codes }, status: 'active' }).lean();
        const structByCode = {};
        for (const s of structs) structByCode[s.internalCode] = s;

        // Cache de cpm + capacidad por referencia (no recalcular por dia).
        const refCache = {};
        const prepareRef = async (code) => {
            if (refCache[code] !== undefined) return refCache[code];
            const s = structByCode[code];
            if (!s) { refCache[code] = null; return null; }
            let bom = s.bom || [];
            if (input.usePieceTimes) { const enr = await enrichBomWithPieceTimes(bom); bom = enr.bom; }
            const cpm = computeCriticalPath(bom, { quantity: 1 });

            // Partes a fabricar por nodo (lineas product) y por productCode (para transversales).
            const pn = {}; const pl = {};
            for (const l of bom) {
                if (l.itemType !== 'product' || !l.warehouseCode) continue;
                const wc = l.warehouseCode; const ph = phaseOf(wc); const rq = Number(l.requiredQuantity) || 0;
                if (!pn[wc]) pn[wc] = { warehouseCode: wc, warehouseName: l.warehouseName || '', phase: ph, partsPerUnit: 0 };
                pn[wc].partsPerUnit += rq;
                const pc = String(l.productCode || '').trim();
                if (pc) {
                    if (!pl[pc]) pl[pc] = { productCode: pc, name: l.name || '', warehouseCode: wc, phase: ph, qtyPerUnit: 0 };
                    pl[pc].qtyPerUnit += rq;
                }
            }
            const ctx = { structure: s, cpm, partsByNode: Object.values(pn), partsList: Object.values(pl) };
            refCache[code] = ctx;
            return ctx;
        };

        // ---- Pre-pasada: que LINEAS de ensamble usan cada area (para el reparto de cuadrilla) ----
        const linesUsing = {};        // codeUpper -> Set(assemblyLine)
        const nodeNameByCode = {};
        for (const p of plans) {
            const ctx = await prepareRef(String(p.referenceCode || '').trim());
            if (!ctx) continue;
            const line = p.assemblyLine || '—';
            for (const n of ctx.cpm.nodeLoad) {
                const U = norm(n.warehouseCode);
                if (!linesUsing[U]) linesUsing[U] = new Set();
                linesUsing[U].add(line);
                nodeNameByCode[n.warehouseCode] = n.warehouseName || '';
            }
        }

        // ---- Modelo de capacidad: cuadrilla por linea = capacidad del area / lineas que la usan ----
        // capacidad_lote(area) = base(area) / lineas(area)   (solo areas con capacidad real; las "sin datos" quedan en 1)
        // La disponibilidad por ausentismo se aplica aparte en el makespan (cap * av).
        const allocatedCapacities = {};   // code -> capacidad por cuadrilla (lo que entra al makespan)
        const availabilityByCode = {};    // code -> disponibilidad
        const capacityModel = [];
        for (const code of Object.keys(nodeNameByCode)) {
            const U = norm(code);
            const { capBase, binding, av } = baseOf(code);
            const lines = (linesUsing[U] && linesUsing[U].size) || 1;
            availabilityByCode[code] = av;
            let crew = null; let effective = null;
            if (capBase > 0) {
                crew = lines > 1 ? capBase / lines : capBase;     // cuadrilla por linea
                allocatedCapacities[code] = crew;                 // capacidad usada en el agendado
                effective = crew * av;                            // operarios/maquinas efectivos por lote
            }
            capacityModel.push({
                warehouseCode: code,
                warehouseName: nodeNameByCode[code] || '',
                binding,
                baseCapacity: capBase || null,
                linesUsing: lines,
                crewPerLine: crew != null ? Number(crew.toFixed(2)) : null,
                availability: Number(av.toFixed(3)),
                effectiveCapacity: effective != null ? Number(effective.toFixed(2)) : null,
                peopleNotWorking: absDetail[U] ? absDetail[U].peopleNotWorkingAvg : null,
                absenceDays: absDetail[U] ? absDetail[U].absenceDays : null,
                permissionDays: absDetail[U] ? absDetail[U].permissionDays : null,
                overtimeHours: absDetail[U] ? absDetail[U].overtimeHours : null,
            });
        }
        capacityModel.sort((a, b) => (b.baseCapacity || 0) - (a.baseCapacity || 0));

        // ---- Recorrer planeaciones y dias ----
        const batches = [];
        const nodeLoadMonth = {};   // code -> { warehouseName, busyTime }
        const weeklyPartsMap = {};  // weekKey|phase|node -> { ..., parts }
        const transMap = {};        // weekKey|productCode -> { ..., totalQty, refs:Set }
        const missingMasters = new Set();
        let minMs = Infinity; let maxMs = -Infinity;
        const counters = { onTime: 0, atRisk: 0, past: 0, batches: 0, plannedQty: 0 };

        for (const p of plans) {
            const code = String(p.referenceCode || '').trim();
            const ctx = await prepareRef(code);
            if (!ctx) { missingMasters.add(code); continue; }

            for (const day of (p.dailyPlan || [])) {
                const qty = Number(day.quantity) || 0;
                if (qty <= 0 || !day.date) continue;
                const [y, mo, d] = String(day.date).split('-').map(Number);
                if (!y || !mo || !d) continue;
                const deliveryDate = new Date(y, mo - 1, d, 18, 0, 0, 0);
                const weekKey = weekKeyOf(deliveryDate);

                const makespan = estimateMakespan(ctx.cpm, {
                    quantity: qty, scrap, capacities: allocatedCapacities, availability: availabilityByCode, hoursPerDay,
                });

                // Agendado por FASE (Crudo no arranca el mismo dia que Acabados/Ensamble).
                const sched = phaseBackwardSchedule(makespan, { dueDate: formatDateTime(deliveryDate), calendar: cal });
                const leadHours = sched ? sched.spanHours : makespan.makespan;
                const start = sched && sched.startDateTime ? parseDateTime(sched.startDateTime)
                    : subtractWorkingHours(deliveryDate, leadHours, cal);
                const phases = sched ? sched.phases.map((ph) => ({
                    phase: ph.phase, label: ph.label,
                    start: ph.start, finish: ph.finish,
                    startMs: ph.start ? parseDateTime(ph.start).getTime() : null,
                    finishMs: ph.finish ? parseDateTime(ph.finish).getTime() : null,
                })) : [];

                let status;
                if (deliveryDate.getTime() <= nowMs) status = 'past';
                else if (start.getTime() < nowMs) status = 'at_risk';
                else status = 'on_time';
                counters[status === 'on_time' ? 'onTime' : status === 'at_risk' ? 'atRisk' : 'past'] += 1;
                counters.batches += 1; counters.plannedQty += qty;

                // Carga del mes por nodo (para contencion de capacidad).
                for (const nd of (makespan.nodes || [])) {
                    const k = nd.warehouseCode;
                    if (!nodeLoadMonth[k]) nodeLoadMonth[k] = { warehouseCode: k, warehouseName: nd.warehouseName, busyTime: 0, operations: 0 };
                    nodeLoadMonth[k].busyTime += nd.busyTime || 0;
                }

                // Partes a fabricar por semana y departamento (Crudo y Terminados).
                for (const part of ctx.partsByNode) {
                    if (!PARTS_PHASES.has(part.phase)) continue;
                    const key = `${weekKey}|${part.phase}|${part.warehouseCode}`;
                    if (!weeklyPartsMap[key]) {
                        weeklyPartsMap[key] = {
                            weekKey, phase: part.phase, warehouseCode: part.warehouseCode,
                            warehouseName: part.warehouseName, parts: 0,
                        };
                    }
                    weeklyPartsMap[key].parts += part.partsPerUnit * qty;
                }

                // Partes transversales (mismo productCode en varias referencias) por semana.
                for (const part of ctx.partsList) {
                    const key = `${weekKey}|${part.productCode}`;
                    if (!transMap[key]) {
                        transMap[key] = {
                            weekKey, productCode: part.productCode, name: part.name,
                            warehouseCode: part.warehouseCode, phase: part.phase, totalQty: 0, refs: new Set(),
                        };
                    }
                    transMap[key].totalQty += part.qtyPerUnit * qty;
                    transMap[key].refs.add(code);
                }

                minMs = Math.min(minMs, start.getTime());
                maxMs = Math.max(maxMs, deliveryDate.getTime());
                batches.push({
                    referenceCode: code,
                    reference: p.reference || ctx.structure.reference || '',
                    productName: ctx.structure.productName || '',
                    assemblyLine: p.assemblyLine || '',
                    date: day.date,
                    weekKey,
                    quantity: qty,
                    leadHours: Number(leadHours.toFixed(2)),
                    leadDays: Number((leadHours / hoursPerDay).toFixed(2)),
                    bottleneckNode: makespan.bottleneckNode,
                    bottleneckName: makespan.bottleneckName,
                    start: formatDateTime(start),
                    finish: formatDateTime(deliveryDate),
                    startMs: start.getTime(),
                    finishMs: deliveryDate.getTime(),
                    status,
                    phases,
                });
            }
        }

        // ---- Contencion por nodo (carga del mes vs capacidad disponible) ----
        const availableHours = hoursPerDay * workDays;
        const nodeContention = Object.values(nodeLoadMonth).map((n) => {
            const utilizationPct = availableHours > 0 ? Number((100 * n.busyTime / availableHours).toFixed(1)) : 0;
            return {
                warehouseCode: n.warehouseCode,
                warehouseName: n.warehouseName,
                requiredHours: Number(n.busyTime.toFixed(1)),
                availableHours: Number(availableHours.toFixed(1)),
                utilizationPct,
                overloaded: utilizationPct > 100,
            };
        }).sort((a, b) => b.utilizationPct - a.utilizationPct);

        batches.sort((a, b) => a.startMs - b.startMs || a.assemblyLine.localeCompare(b.assemblyLine));

        // Resumen por linea de ensamble.
        const byLine = {};
        for (const b of batches) {
            const L = b.assemblyLine || '—';
            if (!byLine[L]) byLine[L] = { assemblyLine: L, batches: 0, quantity: 0, onTime: 0, atRisk: 0, past: 0, references: new Set() };
            byLine[L].batches += 1; byLine[L].quantity += b.quantity;
            byLine[L][b.status === 'on_time' ? 'onTime' : b.status === 'at_risk' ? 'atRisk' : 'past'] += 1;
            byLine[L].references.add(b.referenceCode);
        }
        const lines = Object.values(byLine)
            .map((l) => ({ ...l, references: l.references.size }))
            .sort((a, b) => b.batches - a.batches);

        // ---- Observaciones del calculo de capacidad ----
        const observations = [];
        observations.push('Capacidad por lote = capacidad del área ÷ líneas de ensamble que la usan × disponibilidad. '
            + 'No se asigna el 100% del personal de un área a una sola referencia: se reparte en cuadrillas por línea.');
        for (const c of capacityModel.filter((x) => x.linesUsing > 1 && x.baseCapacity).slice(0, 6)) {
            const unit = c.binding === 'machine' ? 'máquinas' : 'operarios';
            const avTxt = c.availability < 1 ? `; disponibilidad ${Math.round(c.availability * 100)}% (inasistencias/permisos)` : '';
            observations.push(`${c.warehouseCode} ${c.warehouseName}: ${c.baseCapacity} ${unit} ÷ ${c.linesUsing} líneas = ${c.crewPerLine} por cuadrilla${avTxt} → ${c.effectiveCapacity} efectivos por lote.`);
        }
        if (input.useAbsenteeism && absRes.period) {
            observations.push(`Disponibilidad por ausentismo de ${absRes.period}: las inasistencias y permisos reducen la capacidad efectiva; las extras se reportan aparte (informativas, no la suben).`);
        }
        observations.push('Simplificación: dentro de una línea los lotes se asumen secuenciales (una cuadrilla por línea) y cada lote se agenda de forma independiente a su fecha de entrega.');

        // ---- Semanas (Lun-Sab) que cubren el horizonte ----
        const weeks = [];
        if (isFinite(minMs) && isFinite(maxMs)) {
            let w = startOfWeek(new Date(minMs));
            const end = new Date(maxMs);
            for (let guard = 0; guard < 60 && w.getTime() <= end.getTime(); guard++) {
                const wEnd = new Date(w); wEnd.setDate(wEnd.getDate() + 6); wEnd.setHours(23, 59, 59, 999);
                weeks.push({
                    key: weekKeyOf(w),
                    label: `${ddmm(w)} – ${ddmm(wEnd)}`,
                    startMs: w.getTime(),
                    endMs: wEnd.getTime(),
                });
                w = new Date(w); w.setDate(w.getDate() + 7);
            }
        }

        // ---- Partes por semana y departamento (Crudo / Terminados) ----
        const phaseLabel = (ph) => (PHASES[ph] ? PHASES[ph].label : ph);
        const weeklyParts = Object.values(weeklyPartsMap)
            .map((r) => ({ ...r, phaseLabel: phaseLabel(r.phase), parts: Math.round(r.parts) }))
            .sort((a, b) => b.parts - a.parts);

        // ---- Partes transversales (mismo productCode en >=2 referencias) por semana ----
        const transversalParts = Object.values(transMap)
            .filter((t) => t.refs.size >= 2)
            .map((t) => ({
                weekKey: t.weekKey, productCode: t.productCode, name: t.name,
                warehouseCode: t.warehouseCode, phase: t.phase, phaseLabel: phaseLabel(t.phase),
                totalQty: Math.round(t.totalQty), references: [...t.refs], referenceCount: t.refs.size,
            }))
            .sort((a, b) => b.referenceCount - a.referenceCount || b.totalQty - a.totalQty)
            .slice(0, 400);

        return {
            ok: true,
            msg: 'Plan mensual calculado.',
            data: {
                planningMonth, planningYear,
                assemblyLine: input.assemblyLine || null,
                calendar: { hoursPerDay, workDays },
                absenteeismPeriod: absRes.period,
                capacitySource: [input.useMachines && 'machines', input.useWorkforce && 'workforce', input.useAbsenteeism && 'absenteeism'].filter(Boolean).join('+') || 'default',
                timeSource: input.usePieceTimes ? 'pieceTimes+bomFallback' : 'bom',
                now: formatDateTime(now), nowMs,
                timeline: { minMs: isFinite(minMs) ? minMs : null, maxMs: isFinite(maxMs) ? maxMs : null },
                summary: {
                    planningDocs: plans.length,
                    referencesWithMaster: Object.keys(structByCode).length,
                    referencesMissing: missingMasters.size,
                    ...counters,
                },
                allocationModel: 'crew-per-line',
                weeks,
                lines,
                batches,
                nodeContention,
                capacityModel,
                observations,
                weeklyParts,
                transversalParts,
                missingMasters: [...missingMasters],
            },
        };
    } catch (error) {
        if (typeof applogger !== 'undefined') applogger.error(`planMonthDAO: ${error.message}`, { stack: error.stack });
        return { ok: false, msg: 'PLAN-02: Error al calcular el plan mensual.' };
    }
};

module.exports = { planMonthDAO };
