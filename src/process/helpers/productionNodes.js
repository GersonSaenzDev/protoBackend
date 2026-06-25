// src/process/helpers/productionNodes.js
// -------------------------------------------------------------------
// Mapeo unico departamento de RH (staffAssignment.departament) -> nodo de produccion
// (warehouseCode = BO del BOM). Compartido por los importadores que cruzan la nomina
// (importadorNomina.js, importadorAusentismo.js) para no duplicar/desincronizar el mapa.
//
// Revisar si cambian los departamentos de RH. Supuestos a validar:
//   FUNDICION -> FA/FL (se reparte), MADERAS -> HU, TUB-COND-CUAL -> WT, MECANICA -> MV.
// -------------------------------------------------------------------

const normDept = (s) => String(s || '').trim().toUpperCase().replace(/\s+/g, ' ');

// departamento -> nodo(s). Un depto puede alimentar varios nodos (FUNDICION -> FA/FL).
const DEPT_TO_NODE = {
    'ENSAMBLE APARTAMENTO': ['EA'],
    'ACABADOS ESMALTE': ['AE'],
    'ESMALTE': ['AE'],
    'HIDRAULICAS': ['PH'],
    'ENSAMBLE SOBREMESA': ['ES'],
    'ENSAMBLE SOBREMESAS': ['ES'],
    'SUB-ENSAMBLES': ['SE'],
    'SUB-ENSAMBLE': ['SE'],
    'SUB ENSAMBLE': ['SE'],
    'SUBENSAMBLE': ['SE'],
    'ENSAMBLE': ['SE'],
    'ACABADOS PINTURA': ['AP'],
    'ARSOL': ['AR'],
    'PARRILLAS': ['WP'],
    'TROQUELADORAS': ['PT'],
    'VIDRIOS': ['WV'],
    'MECANIZADO VALVULAS': ['MS'],
    'CONJUNTOS ELECTRICOS': ['CE'],
    'CORTE': ['CR'],
    'RESISTENCIAS': ['RS'],
    'MECANIZADO VARIOS': ['MV'],
    'MECANICA': ['MV'],
    'DOBLADORAS': ['PD'],
    'PULIMENTO CROMADO': ['CP'],
    'INYECCION': ['WI'],
    'OXYPLAST': ['OX'],
    'TUB-COND-CUAL': ['WT'],
    'MADERAS': ['HU'],
    'FUNDICION': ['FA', 'FL'],
};

// warehouseCode -> nombre canonico (del BOM/productStructure).
const NODE_NAMES = {
    EA: 'ENSAMBLE APARTAMENTO', AE: 'ACABADOS ESMALTE', PH: 'PRENSAS HIDRAULICAS',
    ES: 'ENSAMBLE SOBREMESAS', SE: 'SUB-ENSAMBLES', AP: 'ACABADOS PINTURA', AR: 'ARSOL',
    WP: 'WEST PARRILLAS', PT: 'PRENSAS TROQUELADORAS', WV: 'VIDRIOS WEST',
    MS: 'MECANIZADOS VALVULAS ESTANDAR', CE: 'CONJUNTOS ELECTRICOS', CR: 'CORTE',
    RS: 'RESISTENCIAS', MV: 'MECANIZADOS VARIOS', PD: 'PRENSAS DOBLADORAS',
    CP: 'PULIMENTO CROMADO', WI: 'WEST INYECCION', OX: 'OXYPLAST', WT: 'TUBERIAS WEST',
    HU: 'HUACALES', FA: 'FUNDICION ALUMINIO', FL: 'FUNDICION LATON',
};

// Devuelve el/los nodo(s) de un departamento (o [] si no mapea).
const nodesForDept = (dept) => DEPT_TO_NODE[normDept(dept)] || [];

module.exports = { normDept, DEPT_TO_NODE, NODE_NAMES, nodesForDept };
