// src/process/helpers/predictiveAnalysis.js
// -------------------------------------------------------------------
// Analisis predictivo del escenario de planeacion. A partir del makespan (carga y
// utilizacion por nodo), el desglose de recursos (maquina vs personal) y la cobertura
// de tiempos (BOM vs pieceTimes), produce:
//   - summary       : titulares del escenario
//   - averages      : promedios (utilizacion, ciclo, capacidad, nodos por tipo)
//   - criticalPoints: nodos/areas con problemas (cuello, saturacion, capacidad sin datos...)
//   - inconsistencies: problemas de calidad de datos (cobertura, estandares desfasados)
//   - observations  : conclusiones en lenguaje natural
//
// Objetivo: hacer visibles procesos/departamentos con problemas que hoy NO se ven en
// la planeacion (p.ej. nodos sin capacidad cargada que el modelo asume en 1).
// -------------------------------------------------------------------

const round = (n, d = 2) => Number((Number(n) || 0).toFixed(d));

// Etiqueta legible del recurso que limita un nodo.
const bindingLabel = (binding) => {
    switch (binding) {
        case 'machine': return 'maquinas';
        case 'labor': return 'personal';
        case 'machine=labor': return 'maquina y personal (empate)';
        case 'default': return 'capacidad por defecto (sin datos)';
        default: return 'capacidad';
    }
};

const SEVERITY_ORDER = { critical: 0, warning: 1, info: 2 };

/**
 * @param {object} p
 * @param {object} p.makespan - resultado de estimateMakespan (nodes, bottleneckNode...)
 * @param {Array}  p.resourceBreakdown - por nodo: machineCapacity/laborCapacity/effectiveCapacity/binding
 * @param {object} p.timeSource - cobertura de tiempos (mode, coveragePct, unitTimeBom...)
 * @param {object} p.feasibility - factibilidad de la fecha objetivo
 * @param {string} p.capacitySource
 * @param {object} [p.absenteeism] - { period, detail:{[code]:{availability, peopleNotWorkingAvg, lostHours...}} }
 * @returns {object}
 */
const buildPredictiveAnalysis = ({ makespan = {}, resourceBreakdown = [], timeSource = {}, feasibility = null, capacitySource = '', absenteeism = null } = {}) => {
    const nodes = makespan.nodes || [];
    const brkByCode = {};
    for (const b of resourceBreakdown) brkByCode[b.warehouseCode] = b;

    const criticalPoints = [];
    const inconsistencies = [];
    const observations = [];

    // ---------- Promedios ----------
    const n = nodes.length;
    const sum = (arr, f) => arr.reduce((s, x) => s + (Number(f(x)) || 0), 0);
    const avgUtilization = n ? round(sum(nodes, (x) => x.utilization) / n, 1) : 0;
    const avgCycleTime = n ? round(sum(nodes, (x) => x.cycleTime) / n, 4) : 0;
    const avgCapacity = n ? round(sum(nodes, (x) => x.capacity) / n, 1) : 0;
    const totalOperations = sum(nodes, (x) => x.operations);

    let machineBound = 0; let laborBound = 0; let unmodeled = 0;
    for (const b of resourceBreakdown) {
        if (b.binding === 'machine') machineBound += 1;
        else if (b.binding === 'labor') laborBound += 1;
        else if (b.binding === 'default') unmodeled += 1;
    }

    const averages = {
        nodes: n,
        avgUtilization,
        avgCycleTime,
        avgCapacity,
        totalOperations,
        machineBoundNodes: machineBound,
        laborBoundNodes: laborBound,
        unmodeledNodes: unmodeled,
    };

    // ---------- Punto critico: cuello de botella ----------
    const bnCode = makespan.bottleneckNode;
    const bn = nodes.find((x) => x.warehouseCode === bnCode);
    if (bn) {
        const brk = brkByCode[bnCode];
        const m = brk && brk.machineCapacity != null ? brk.machineCapacity : '—';
        const l = brk && brk.laborCapacity != null ? brk.laborCapacity : '—';
        criticalPoints.push({
            warehouseCode: bnCode,
            warehouseName: bn.warehouseName || (brk && brk.warehouseName) || '',
            severity: 'critical',
            type: 'bottleneck',
            title: `Cuello de botella: ${bnCode}`,
            detail: `Marca el ritmo del lote${brk ? `, limitado por ${bindingLabel(brk.binding)}` : ''}. `
                + `Capacidad efectiva ${bn.capacity} (maquinas ${m}, personal ${l}); trabaja al ${bn.utilization}% del makespan.`,
            metrics: { utilization: bn.utilization, cycleTime: bn.cycleTime, capacity: bn.capacity, binding: brk ? brk.binding : null },
        });
    }

    // ---------- Puntos criticos: nodos muy utilizados (cerca de saturacion) ----------
    for (const nd of nodes) {
        if (nd.warehouseCode === bnCode) continue;
        if (nd.utilization >= 75) {
            const brk = brkByCode[nd.warehouseCode];
            criticalPoints.push({
                warehouseCode: nd.warehouseCode,
                warehouseName: nd.warehouseName,
                severity: nd.utilization >= 90 ? 'critical' : 'warning',
                type: 'highUtilization',
                title: `${nd.warehouseCode} casi saturado (${nd.utilization}%)`,
                detail: `Trabaja al ${nd.utilization}% del makespan${brk ? `, limitado por ${bindingLabel(brk.binding)}` : ''}; poco margen ante imprevistos o picos.`,
                metrics: { utilization: nd.utilization, cycleTime: nd.cycleTime, capacity: nd.capacity, binding: brk ? brk.binding : null },
            });
        }
    }

    // ---------- Puntos criticos: capacidad SIN datos (el modelo asume 1) ----------
    for (const b of resourceBreakdown) {
        if (b.binding !== 'default') continue;
        const nd = nodes.find((x) => x.warehouseCode === b.warehouseCode);
        criticalPoints.push({
            warehouseCode: b.warehouseCode,
            warehouseName: b.warehouseName,
            severity: nd && nd.utilization >= 50 ? 'critical' : 'warning',
            type: 'unmodeledCapacity',
            title: `${b.warehouseCode} sin capacidad cargada`,
            detail: `No tiene maquinas ni personal asociado: el modelo asume capacidad 1 y puede ser un cuello OCULTO. `
                + `Falta mapear ${b.warehouseCode} a maquinas o a un departamento de nomina.`,
            metrics: { effectiveCapacity: b.effectiveCapacity, utilization: nd ? nd.utilization : null, binding: 'default' },
        });
    }

    // ---------- Puntos criticos: fragilidad por poco personal ----------
    for (const b of resourceBreakdown) {
        if (b.binding === 'labor' && b.laborCapacity != null && b.laborCapacity <= 3) {
            const nd = nodes.find((x) => x.warehouseCode === b.warehouseCode);
            criticalPoints.push({
                warehouseCode: b.warehouseCode,
                warehouseName: b.warehouseName,
                severity: 'warning',
                type: 'laborFragility',
                title: `${b.warehouseCode} depende de ${b.laborCapacity} operario(s)`,
                detail: `Solo ${b.laborCapacity} persona(s) sostiene(n) este nodo; una ausencia recorta fuerte la capacidad.`,
                metrics: { laborCapacity: b.laborCapacity, utilization: nd ? nd.utilization : null },
            });
        }
    }

    // ---------- Inconsistencias: cobertura y desfase de tiempos ----------
    const mode = timeSource && timeSource.mode ? timeSource.mode : 'bom';
    if (mode.startsWith('pieceTimes')) {
        const cov = timeSource.coveragePct != null ? timeSource.coveragePct : 0;
        if (timeSource.fallbackToBom > 0) {
            inconsistencies.push({
                type: 'timeCoverage',
                severity: cov < 70 ? 'warning' : 'info',
                title: `Cobertura de tiempos reales: ${cov}%`,
                detail: `${timeSource.enrichedFromPieceTimes} de ${timeSource.lines} lineas usan el tiempo real de pieceTimes; `
                    + `${timeSource.fallbackToBom} caen al estandar del BOM. A mayor cobertura, mas confiable la proyeccion.`,
                metrics: { coveragePct: cov, enriched: timeSource.enrichedFromPieceTimes, fallback: timeSource.fallbackToBom },
            });
        }
        if (timeSource.unitTimeBom > 0) {
            const diff = (timeSource.unitTimePieceTimes || 0) - timeSource.unitTimeBom;
            const pct = round(100 * diff / timeSource.unitTimeBom, 1);
            if (Math.abs(pct) >= 10) {
                inconsistencies.push({
                    type: 'timeDiscrepancy',
                    severity: 'info',
                    title: `Tiempo/u ${pct < 0 ? 'menor' : 'mayor'} que el estandar del BOM (${pct}%)`,
                    detail: `Con pieceTimes el tiempo por unidad es ${Math.abs(pct)}% ${pct < 0 ? 'menor' : 'mayor'} `
                        + `(${round(timeSource.unitTimePieceTimes, 3)} h vs ${round(timeSource.unitTimeBom, 3)} h del BOM). `
                        + `Sugiere estandares de ingenieria desactualizados frente a los tiempos reales.`,
                    metrics: { unitTimeBom: timeSource.unitTimeBom, unitTimePieceTimes: timeSource.unitTimePieceTimes, deltaPct: pct },
                });
            }
        }
    } else {
        inconsistencies.push({
            type: 'timeSourceBom',
            severity: 'info',
            title: 'Calculo con tiempos del BOM',
            detail: 'No se activo pieceTimes: la proyeccion usa el tiempo estandar (Tiempo MO) del BOM, '
                + 'que puede estar desactualizado frente a los tiempos reales por operacion.',
            metrics: {},
        });
    }

    // ---------- Ausentismo: disponibilidad por nodo (mes anterior) ----------
    let absenteeismSummary = null;
    if (absenteeism && absenteeism.detail && Object.keys(absenteeism.detail).length) {
        const rows = Object.values(absenteeism.detail);
        const totals = rows.reduce((a, r) => ({
            peopleNotWorking: a.peopleNotWorking + (r.peopleNotWorkingAvg || 0),
            lostHours: a.lostHours + (r.lostHours || 0),
            overtimeHours: a.overtimeHours + (r.overtimeHours || 0),
            absenceDays: a.absenceDays + (r.absenceDays || 0),
            permissionDays: a.permissionDays + (r.permissionDays || 0),
        }), { peopleNotWorking: 0, lostHours: 0, overtimeHours: 0, absenceDays: 0, permissionDays: 0 });
        const avgAvailability = rows.length ? round(sum(rows, (r) => r.availability) / rows.length * 100, 1) : 100;

        absenteeismSummary = {
            period: absenteeism.period,
            nodes: rows.length,
            avgAvailabilityPct: avgAvailability,
            peopleNotWorkingAvg: round(totals.peopleNotWorking, 1),
            lostHours: round(totals.lostHours, 0),
            overtimeHours: round(totals.overtimeHours, 0),
            absenceDays: round(totals.absenceDays, 0),
            permissionDays: round(totals.permissionDays, 1),
        };

        // Puntos criticos: nodos con baja disponibilidad por ausentismo.
        for (const r of rows) {
            if (r.availability == null || r.availability >= 0.9) continue;
            const pct = Math.round((1 - r.availability) * 100);
            criticalPoints.push({
                warehouseCode: r.warehouseCode,
                warehouseName: r.warehouseName,
                severity: r.availability < 0.8 ? 'critical' : 'warning',
                type: 'absenteeism',
                title: `${r.warehouseCode} pierde ${pct}% de capacidad por ausentismo`,
                detail: `En ${absenteeism.period} faltaron en promedio ${r.peopleNotWorkingAvg} persona(s)/dia `
                    + `(${r.absenceDays} inasistencia(s) + ${r.permissionDays} dia(s) de permiso, ${r.lostHours} h perdidas). `
                    + `Disponibilidad efectiva ${Math.round(r.availability * 100)}%.`,
                metrics: { availability: r.availability, peopleNotWorkingAvg: r.peopleNotWorkingAvg, lostHours: r.lostHours },
            });
        }

        // Inconsistencia: marcaciones reales muy distintas de lo reportado.
        for (const r of rows) {
            if (r.markingsVsReportedDelta == null || Math.abs(r.markingsVsReportedDelta) < 0.15) continue;
            const more = r.markingsVsReportedDelta > 0;
            inconsistencies.push({
                type: 'attendanceMismatch',
                severity: 'warning',
                title: `${r.warehouseCode}: asistencia real ${more ? 'mayor' : 'menor'} a lo reportado`,
                detail: `Las marcaciones indican asistencia del ${Math.round((r.attendanceRate || 0) * 100)}% vs `
                    + `disponibilidad reportada ${Math.round(r.availability * 100)}%. `
                    + `${more ? 'Posibles inasistencias/permisos no registrados al alza' : 'Faltas no reportadas'}: revisar registro de novedades.`,
                metrics: { attendanceRate: r.attendanceRate, availability: r.availability, delta: r.markingsVsReportedDelta },
            });
        }
    }

    // ---------- Observaciones (sintesis en lenguaje natural) ----------
    if (bn) {
        const brk = brkByCode[bnCode];
        observations.push(
            `El recurso critico es ${bnCode}${bn.warehouseName ? ` (${bn.warehouseName})` : ''}`
            + `${brk ? `, limitado por ${bindingLabel(brk.binding)}` : ''}, al ${bn.utilization}% de utilizacion.`,
        );
    }
    if (unmodeled > 0) {
        observations.push(`${unmodeled} nodo(s) no tienen capacidad cargada (ni maquinas ni personal): son puntos ciegos del plan actual.`);
    }
    if (laborBound > machineBound && (laborBound + machineBound) > 0) {
        observations.push(`El plan esta dominado por mano de obra: ${laborBound} nodos limitados por personal vs ${machineBound} por maquina; la nomina es el factor decisivo.`);
    } else if (machineBound > 0 && machineBound >= laborBound) {
        observations.push(`${machineBound} nodos estan limitados por maquina y ${laborBound} por personal.`);
    }
    if (absenteeismSummary) {
        observations.push(
            `Por ausentismo de ${absenteeismSummary.period}, en promedio ${absenteeismSummary.peopleNotWorkingAvg} persona(s)/dia no trabajan `
            + `(disponibilidad media ${absenteeismSummary.avgAvailabilityPct}%, ~${absenteeismSummary.lostHours} h-hombre perdidas/mes). `
            + `Esto reduce la capacidad real de todas las areas y, agregado, retrasa toda la produccion.`,
        );
    }
    if (feasibility && feasibility.dueDate) {
        if (feasibility.feasible === false) {
            observations.push(`La fecha objetivo ${feasibility.dueDate} NO es factible: faltan ${feasibility.deficitDays} dias habiles. La entrega mas temprana posible es ${feasibility.earliestDueDate}.`);
        } else if (feasibility.feasible === true) {
            observations.push(`La fecha objetivo ${feasibility.dueDate} es factible con inicio sugerido ${feasibility.scheduledStart}.`);
        }
    }

    // Orden por severidad y, dentro de cada nivel, por utilizacion.
    criticalPoints.sort((a, b) => (SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
        || ((b.metrics && b.metrics.utilization || 0) - (a.metrics && a.metrics.utilization || 0)));

    return {
        summary: {
            bottleneckNode: bnCode || null,
            bottleneckName: makespan.bottleneckName || '',
            makespanDays: makespan.makespanDays != null ? makespan.makespanDays : null,
            capacitySource,
            timeSourceMode: mode,
            coveragePct: timeSource && timeSource.coveragePct != null ? timeSource.coveragePct : null,
            feasible: feasibility ? feasibility.feasible : null,
            criticalCount: criticalPoints.filter((c) => c.severity === 'critical').length,
            warningCount: criticalPoints.filter((c) => c.severity === 'warning').length,
        },
        averages,
        absenteeismSummary,
        criticalPoints,
        inconsistencies,
        observations,
    };
};

module.exports = { buildPredictiveAnalysis, bindingLabel };
