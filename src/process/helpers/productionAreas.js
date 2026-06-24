// src/process/helpers/productionAreas.js
// -------------------------------------------------------------------
// Macro-fases de produccion Indusel y precedencia entre ellas.
//
// Las areas operativas (definidas en produccion_db.productionAreas) se agrupan en
// macro-fases. El BOM identifica cada operacion por su codigo de bodega (BO); aqui
// se mapea cada BO a su fase. La precedencia entre fases gobierna el agendado hacia
// atras: una fase no puede iniciar hasta que TODAS sus fases prerequisito terminen.
//
//   Crudo  +  Satelites  +  Vidrios        -> arrancan al inicio (en paralelo)
//   Acabados            (depende de Crudo)
//   Subensamble         (depende de Acabados + Satelites + Vidrios + Almacen)
//   Ensamble            (depende de Subensamble)
// -------------------------------------------------------------------

// Orden de "etapa" (solo informativo / para ordenar visualmente).
const PHASES = {
    crudo:       { key: 'crudo',       label: 'Crudo',       stage: 1, dependsOn: [] },
    satelites:   { key: 'satelites',   label: 'Satélites',   stage: 1, dependsOn: [] },
    vidrios:     { key: 'vidrios',     label: 'Vidrios',     stage: 1, dependsOn: [] },
    almacen:     { key: 'almacen',     label: 'Almacén',     stage: 1, dependsOn: [] },
    acabados:    { key: 'acabados',    label: 'Acabados',    stage: 2, dependsOn: ['crudo'] },
    subensamble: { key: 'subensamble', label: 'Subensamble', stage: 3, dependsOn: ['acabados', 'satelites', 'vidrios', 'almacen'] },
    ensamble:    { key: 'ensamble',    label: 'Ensamble',    stage: 4, dependsOn: ['subensamble'] },
};

// Mapa codigo de bodega (BO del BOM) -> fase.
const AREA_PHASE = {
    // Crudo (materia prima / conformado)
    CR: 'crudo', PD: 'crudo', PH: 'crudo', PT: 'crudo', CP: 'crudo',
    WP: 'crudo', WT: 'crudo', AR: 'crudo', NP: 'crudo',
    // Acabados (esmalte / pintura / oxyplast) - depende de Crudo
    AE: 'acabados', AP: 'acabados', OX: 'acabados',
    // Satelites (subconjuntos fabricados en paralelo)
    CE: 'satelites', FA: 'satelites', FL: 'satelites', MV: 'satelites',
    MS: 'satelites', RS: 'satelites', WI: 'satelites',
    // Vidrios
    WV: 'vidrios',
    // Subensamble
    SE: 'subensamble',
    // Ensamble (final + empaque)
    EA: 'ensamble', ED: 'ensamble', EH: 'ensamble', ES: 'ensamble',
    PR: 'ensamble', HU: 'ensamble',
};

/** Fase de un codigo de bodega; 'crudo' por defecto para codigos no mapeados. */
const phaseOf = (warehouseCode) => AREA_PHASE[String(warehouseCode || '').trim().toUpperCase()] || 'crudo';

/**
 * Resuelve los prerequisitos efectivos de una fase cuando algunos prerequisitos no
 * estan presentes en la orden: reemplaza la fase ausente por sus propios prerequisitos
 * (las aristas "saltan" la fase faltante).
 */
const effectivePrereqs = (phaseKey, presentSet, seen = new Set()) => {
    const out = new Set();
    for (const dep of (PHASES[phaseKey]?.dependsOn || [])) {
        if (seen.has(dep)) continue;
        seen.add(dep);
        if (presentSet.has(dep)) out.add(dep);
        else for (const up of effectivePrereqs(dep, presentSet, seen)) out.add(up);
    }
    return [...out];
};

module.exports = { PHASES, AREA_PHASE, phaseOf, effectivePrereqs };
