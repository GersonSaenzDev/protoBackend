// src/process/dao/productStructureDao.js
const { applogger, apploggerInfo } = require('../../utils/logger');
const productStructure = require('../model/productStructure');
const { computeCriticalPath, estimateMakespan } = require('../helpers/criticalPath');
const { phaseBackwardSchedule } = require('../helpers/scheduling');
const {
    resolveCalendar,
    parseDateTime,
    formatDateTime,
    getDateTimeCO,
    addWorkingHours,
    subtractWorkingHours,
    workingHoursBetween,
} = require('../../utils/dateTime');
const { resolveNodeResources } = require('./machineDao');
const { resolveNodeLabor } = require('./workforceDao');
const { getTotalTimeMap } = require('./pieceTimeDao');
const { resolveNodeAvailability, previousMonthOf } = require('./absenteeismDao');
const { buildPredictiveAnalysis } = require('../helpers/predictiveAnalysis');

/**
 * Enriquece el standardTime (Tiempo MO del BOM) con el tiempo real por operacion de
 * pieceTimes (totalTimeH), cruzando por productCode. Donde no hay match en pieceTimes,
 * conserva el standardTime del BOM (cobertura 100%). Devuelve un BOM nuevo (no muta) y
 * un resumen de cobertura para mostrar en el front.
 *
 * @param {Array} bom
 * @returns {Promise<{bom:Array, timeSource:object}>}
 */
const enrichBomWithPieceTimes = async (bom = []) => {
    const codes = bom.map((l) => l.productCode).filter(Boolean);
    const ptMap = await getTotalTimeMap(codes);

    let enriched = 0; let fallback = 0; let changed = 0;
    let stdSum = 0; let newSum = 0;
    const newBom = bom.map((l) => {
        const std = Number(l.standardTime) || 0;
        stdSum += std;
        const hit = l.productCode ? ptMap[l.productCode] : null;
        if (hit) {
            enriched += 1;
            const pt = Number(hit.timeH) || 0;
            if (Math.abs(pt - std) > 1e-9) changed += 1;
            newSum += pt;
            return { ...l, standardTime: pt, timeSource: 'pieceTimes' };
        }
        fallback += 1;
        newSum += std;
        return { ...l, timeSource: 'bom' };
    });

    return {
        bom: newBom,
        timeSource: {
            mode: 'pieceTimes+bomFallback',
            lines: bom.length,
            enrichedFromPieceTimes: enriched,
            changedVsBom: changed,
            fallbackToBom: fallback,
            coveragePct: bom.length ? Number((100 * enriched / bom.length).toFixed(1)) : 0,
            unitTimeBom: Number(stdSum.toFixed(6)),
            unitTimePieceTimes: Number(newSum.toFixed(6)),
        },
    };
};

/**
 * Segmenta un EAN-13 en sus partes (convencion Indusel).
 *   countryCode (0-3) | induselCode (3-7) | productCode (7-13, 6 digitos = referencia+color)
 * @param {string} ean
 * @returns {{countryCode:string, induselCode:string, productCode:string}}
 */
const segmentEan = (ean = '') => {
    const e = String(ean).trim();
    return {
        countryCode: e.substring(0, 3),
        induselCode: e.substring(3, 7),
        productCode: e.substring(7, 13),
    };
};

/**
 * Obtiene la estructura (BOM) de un producto por EAN o por codigo interno.
 * Acepta cualquiera de los dos para flexibilidad del frontend.
 *
 * @param {{ean?:string, internalCode?:string}} query
 * @returns {Promise<{ok:boolean, msg:string, data?:object}>}
 */
const getStructureDAO = async ({ ean, internalCode } = {}) => {
    try {
        const filter = {};
        if (ean) filter.ean = String(ean).trim();
        else if (internalCode) filter.internalCode = String(internalCode).trim();
        else {
            return { ok: false, msg: 'PSTRUCT-01: Se requiere ean o internalCode.' };
        }

        const structure = await productStructure.findOne(filter).lean();

        if (!structure) {
            return { ok: false, msg: `PSTRUCT-02: No existe estructura para ${ean || internalCode}.` };
        }

        return { ok: true, msg: 'Estructura encontrada.', data: structure };

    } catch (error) {
        if (typeof applogger !== 'undefined') {
            applogger.error(`getStructureDAO: ${error.message}`, { stack: error.stack });
        }
        return { ok: false, msg: 'PSTRUCT-03: Error al consultar la estructura del producto.' };
    }
};

/**
 * Lista las referencias cargadas (resumen para selector del piloto).
 * @returns {Promise<{ok:boolean, msg:Array}>}
 */
const listStructuresDAO = async () => {
    try {
        const list = await productStructure
            .find({ status: 'active' })
            .select('ean internalCode reference productName sourceFile')
            .lean();

        return { ok: true, msg: list };

    } catch (error) {
        if (typeof applogger !== 'undefined') {
            applogger.error(`listStructuresDAO: ${error.message}`, { stack: error.stack });
        }
        return { ok: false, msg: 'PSTRUCT-04: Error al listar las estructuras.' };
    }
};

/**
 * Calcula la ruta critica (CPM) de una referencia: T_total, la cadena de
 * operaciones que la determina y la carga de tiempo por nodo.
 *
 * @param {{ean?:string, internalCode?:string, quantity?:number}} query
 * @returns {Promise<{ok:boolean, msg:string, data?:object}>}
 */
const getCriticalPathDAO = async ({ ean, internalCode, quantity } = {}) => {
    try {
        const structRes = await getStructureDAO({ ean, internalCode });
        if (!structRes.ok) return structRes;

        const s = structRes.data;
        const cpm = computeCriticalPath(s.bom || [], { quantity });

        return {
            ok: true,
            msg: 'Ruta critica calculada.',
            data: {
                ean: s.ean,
                internalCode: s.internalCode,
                reference: s.reference,
                productName: s.productName,
                ...cpm,
            },
        };
    } catch (error) {
        if (typeof applogger !== 'undefined') {
            applogger.error(`getCriticalPathDAO: ${error.message}`, { stack: error.stack });
        }
        return { ok: false, msg: 'PSTRUCT-05: Error al calcular la ruta critica.' };
    }
};

/**
 * Estima el makespan (tiempo real del lote) con recursos finitos combinando la
 * ruta critica y la carga por nodo. Permite pasar la capacidad (maquinas en
 * paralelo) de cada bodega/area y las horas/dia para expresarlo en dias.
 *
 * @param {{ean?:string, internalCode?:string, quantity?:number, scrap?:number,
 *          capacities?:object, hoursPerDay?:number}} input
 * @returns {Promise<{ok:boolean, msg:string, data?:object}>}
 */
const estimateMakespanDAO = async (input = {}) => {
    try {
        const { ean, internalCode, quantity, scrap, capacities, availability, qualityRate, hoursPerDay } = input;
        const structRes = await getStructureDAO({ ean, internalCode });
        if (!structRes.ok) return structRes;

        const s = structRes.data;
        const cpm = computeCriticalPath(s.bom || [], { quantity });
        const makespan = estimateMakespan(cpm, { quantity, scrap, capacities, availability, qualityRate, hoursPerDay });

        return {
            ok: true,
            msg: 'Makespan estimado.',
            data: {
                ean: s.ean,
                internalCode: s.internalCode,
                reference: s.reference,
                productName: s.productName,
                operationsCount: cpm.operationsCount,
                branches: cpm.branches,
                ...makespan,
            },
        };
    } catch (error) {
        if (typeof applogger !== 'undefined') {
            applogger.error(`estimateMakespanDAO: ${error.message}`, { stack: error.stack });
        }
        return { ok: false, msg: 'PSTRUCT-06: Error al estimar el makespan.' };
    }
};

/**
 * Analisis de factibilidad de la fecha de entrega. Regla dura del negocio: una orden
 * NUNCA puede iniciar antes del dia actual. Si la fecha objetivo no alcanza, devuelve
 * el detalle matematico (horas/dias disponibles vs requeridos) y la fecha mas temprana
 * en que SI se podria entregar (hoy + dias requeridos en calendario laboral).
 *
 * @param {{schedule:object, dueDate?:string, now?:string, calendar:object}} p
 * @returns {object|null}
 */
const buildFeasibility = ({ schedule, dueDate, now, calendar } = {}) => {
    if (!schedule) return null;

    const hpd = calendar.hoursPerDay > 0 ? calendar.hoursPerDay : 8;
    const nowDate = now ? parseDateTime(now) : parseDateTime(getDateTimeCO());
    const requiredHours = schedule.spanHours || 0;
    const requiredDays = Number((requiredHours / hpd).toFixed(2));

    // Fecha de entrega mas temprana posible si se arranca HOY.
    const earliestFinish = addWorkingHours(nowDate, requiredHours, calendar);

    const result = {
        now: formatDateTime(nowDate),
        requiredHours: Number(requiredHours.toFixed(4)),
        requiredDays,
        earliestStart: formatDateTime(nowDate),
        earliestDueDate: formatDateTime(earliestFinish),
        // Campos que dependen de tener fecha objetivo:
        dueDate: dueDate || null,
        feasible: null,
        scheduledStart: null,
        availableHours: null,
        availableDays: null,
        deficitHours: null,
        deficitDays: null,
        reason: null,
    };

    if (dueDate) {
        const due = parseDateTime(dueDate);
        const scheduledStart = subtractWorkingHours(due, requiredHours, calendar);
        const availableHours = workingHoursBetween(nowDate, due, calendar);
        const feasible = scheduledStart.getTime() >= nowDate.getTime();
        const deficitHours = Math.max(0, Number((requiredHours - availableHours).toFixed(4)));

        result.feasible = feasible;
        result.scheduledStart = formatDateTime(scheduledStart);
        result.availableHours = Number(availableHours.toFixed(4));
        result.availableDays = Number((availableHours / hpd).toFixed(2));
        result.deficitHours = deficitHours;
        result.deficitDays = Number((deficitHours / hpd).toFixed(2));
        result.reason = feasible
            ? `Hay ${result.availableDays} días hábiles disponibles y se requieren ${requiredDays}; el inicio (${result.scheduledStart}) es posterior a hoy.`
            : `Se requieren ${requiredDays} días hábiles (${requiredHours.toFixed(1)} h) pero solo hay ${result.availableDays} entre hoy y la entrega: faltan ${result.deficitDays} días. El inicio tendría que ser ${result.scheduledStart}, antes de hoy (${result.now}). La fecha más temprana posible es ${result.earliestDueDate}.`;
    }

    return result;
};

/**
 * Plan completo de una referencia: ruta critica + makespan (capacidad finita,
 * tomada de las maquinas si useMachines) + agendado hacia atras desde el dia D.
 * Es la funcion que alimenta la pantalla de ingreso de orden (fecha + cantidad).
 *
 * @param {{ean?:string, internalCode?:string, quantity?:number, scrap?:number,
 *          capacities?:object, useMachines?:boolean, dueDate?:string, calendar?:object, now?:string}} input
 * @returns {Promise<{ok:boolean, msg:string, data?:object}>}
 */
const planScheduleDAO = async (input = {}) => {
    try {
        const { ean, internalCode, quantity, scrap, dueDate, calendar } = input;
        const structRes = await getStructureDAO({ ean, internalCode });
        if (!structRes.ok) return structRes;
        const s = structRes.data;

        // Tiempo por operacion: por defecto el standardTime (Tiempo MO) del BOM.
        // Con usePieceTimes, se enriquece con el tiempo real de pieceTimes (totalTimeH)
        // cruzando por productCode, conservando el standardTime donde no haya match.
        let bom = s.bom || [];
        let timeSource = { mode: 'bom', lines: bom.length };
        if (input.usePieceTimes) {
            const enr = await enrichBomWithPieceTimes(bom);
            bom = enr.bom;
            timeSource = enr.timeSource;
        }

        const cpm = computeCriticalPath(bom, { quantity });

        // Capacidad y disponibilidad por nodo.
        //   - Si viene capacities explicito en el input, manda (override total).
        //   - Si no, se deriva de los recursos: maquinas (useMachines) y/o mano de obra
        //     (useWorkforce). Cuando ambos aplican en un nodo, la capacidad efectiva es
        //     min(maquinas, operarios): el recurso mas escaso limita las estaciones en paralelo.
        let capacities = input.capacities || {};
        let availability = input.availability || {};
        let machineCapacities = {};
        let laborCapacities = {};
        let resourceBreakdown = [];
        let capacitySource;
        let absenteeism = null;   // { period, detail } cuando useAbsenteeism

        if (input.capacities) {
            capacitySource = 'explicit';
        } else {
            let machineAvailability = {};
            if (input.useMachines) {
                const res = await resolveNodeResources(cpm.nodeLoad);
                machineCapacities = res.capacities;
                machineAvailability = res.availability;
            }
            if (input.useWorkforce) {
                const wf = await resolveNodeLabor(cpm.nodeLoad);
                laborCapacities = wf.laborCapacity;
            }

            // Disponibilidad de M.O. por ausentismo del mes anterior (factor 0..1 por nodo).
            let laborAvailability = {};
            if (input.useAbsenteeism) {
                const refMonth = input.absenteeismMonth || previousMonthOf(dueDate || input.now);
                const ab = await resolveNodeAvailability(cpm.nodeLoad, refMonth);
                laborAvailability = ab.availability;
                absenteeism = { period: ab.period, detail: ab.detail };
            }

            // Capacidad efectiva por nodo = min de los recursos presentes (o el unico que exista).
            const codes = new Set([...Object.keys(machineCapacities), ...Object.keys(laborCapacities)]);
            for (const code of codes) {
                const m = Number(machineCapacities[code]) || 0;
                const l = Number(laborCapacities[code]) || 0;
                capacities[code] = (m > 0 && l > 0) ? Math.min(m, l) : (m > 0 ? m : l);
            }

            capacitySource = (input.useMachines && input.useWorkforce) ? 'machines+workforce'
                : input.useWorkforce ? 'workforce'
                : input.useMachines ? 'machines'
                : 'default';
            if (input.useAbsenteeism) capacitySource += '+absenteeism';

            // Desglose por nodo: que recurso limita y la disponibilidad aplicada.
            // La disponibilidad del nodo = la del recurso que lo limita: maquina -> disponib.
            // de maquina; personal/sin datos -> disponib. por ausentismo (default 1 si no hay).
            resourceBreakdown = (cpm.nodeLoad || []).map((n) => {
                const code = n.warehouseCode;
                const m = Number(machineCapacities[code]) || 0;
                const l = Number(laborCapacities[code]) || 0;
                const effective = capacities[code] > 0 ? capacities[code] : 1;
                let binding;
                if (m > 0 && l > 0) binding = m < l ? 'machine' : (l < m ? 'labor' : 'machine=labor');
                else if (m > 0) binding = 'machine';
                else if (l > 0) binding = 'labor';
                else binding = 'default';

                const machineAv = machineAvailability[code];
                const laborAv = laborAvailability[code];
                let nodeAv;
                if (input.availability && input.availability[code] != null) nodeAv = input.availability[code];
                else if (binding === 'machine') nodeAv = machineAv != null ? machineAv : 1;
                else nodeAv = laborAv != null ? laborAv : (machineAv != null ? machineAv : 1);
                availability[code] = nodeAv;

                return {
                    warehouseCode: code,
                    warehouseName: n.warehouseName,
                    machineCapacity: m || null,
                    laborCapacity: l || null,
                    effectiveCapacity: effective,
                    binding,
                    availability: Number(nodeAv.toFixed(3)),
                    laborAvailability: laborAv != null ? Number(laborAv.toFixed(3)) : null,
                };
            });
        }
        const qualityRate = input.qualityRate || {};  // tasa de rechazo de Calidad por nodo (what-if)

        const resolvedCal = resolveCalendar(calendar);
        const hoursPerDay = resolvedCal.hoursPerDay;
        const makespan = estimateMakespan(cpm, { quantity, scrap, capacities, availability, qualityRate, hoursPerDay });

        // Agendado hacia atras por macro-fase (Crudo -> Acabados -> Subensamble -> Ensamble).
        // Se calcula siempre (aunque no haya fecha objetivo) para conocer los dias requeridos.
        const schedule = phaseBackwardSchedule(makespan, { dueDate, calendar });

        // Factibilidad: el inicio NUNCA puede ser anterior al dia actual.
        const feasibility = buildFeasibility({ schedule, dueDate, now: input.now, calendar: resolvedCal });

        // Analisis predictivo del escenario: puntos criticos, inconsistencias y observaciones.
        const predictiveAnalysis = buildPredictiveAnalysis({
            makespan, resourceBreakdown, timeSource, feasibility, capacitySource, absenteeism,
        });

        return {
            ok: true,
            msg: 'Plan calculado.',
            data: {
                ean: s.ean,
                internalCode: s.internalCode,
                reference: s.reference,
                productName: s.productName,
                quantity: makespan.quantity,
                capacitySource,
                timeSource,
                resourceBreakdown,
                absenteeism,
                predictiveAnalysis,
                criticalPath: { unitTime: cpm.unitTime, totalTime: cpm.totalTime, branches: cpm.branches, path: cpm.path },
                makespan,
                schedule,
                feasibility,
            },
        };
    } catch (error) {
        if (typeof applogger !== 'undefined') {
            applogger.error(`planScheduleDAO: ${error.message}`, { stack: error.stack });
        }
        return { ok: false, msg: 'PSTRUCT-07: Error al calcular el plan/agendado.' };
    }
};

module.exports = {
    segmentEan,
    getStructureDAO,
    listStructuresDAO,
    getCriticalPathDAO,
    estimateMakespanDAO,
    planScheduleDAO,
    enrichBomWithPieceTimes,
};
