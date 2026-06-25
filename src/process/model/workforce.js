// src/process/model/workforce.js
// -------------------------------------------------------------------
// Capacidad de MANO DE OBRA por nodo de produccion (snapshot de nomina).
// Origen: base 'indusel', coleccion 'staffs' (RH/biometria). Se agrega el personal
// ACTIVO con cargo operativo por departamento de produccion y se mapea al nodo
// (warehouseCode) que usan pieceTimes y el BOM (productStructure).
//
// Es el analogo de 'machines' pero para personas: headcount = operarios en paralelo.
// El cálculo de produccion combina ambos: capacidad efectiva del nodo = min(maquinas, operarios).
//
// Esta coleccion vive en la base 'prototype' (igual que machines/pieceTimes); el
// importador (importadorNomina.js) la refresca leyendo indusel.staffs.
// -------------------------------------------------------------------
const { Schema, model } = require('mongoose');

const STATUS = ['active', 'inactive'];

const WorkforceSchema = new Schema({
    warehouseCode: { type: String, trim: true, required: true }, // nodo: CR, PT, AE... (= BO del BOM / Bodega de pieceTimes)
    warehouseName: { type: String, trim: true },                 // nombre del nodo (ACABADOS ESMALTE...)
    area: { type: String, trim: true, default: 'PRODUCCION' },   // area de staffAssignment.area

    // Departamento(s) de staffAssignment.departament que alimentan este nodo.
    departments: [{ type: String, trim: true }],

    headcount: { type: Number, default: 0 },                     // operarios ACTIVOS de cargo operativo (= capacidad de M.O.)
    totalAssigned: { type: Number, default: 0 },                 // todos los activos del depto (incluye indirectos), referencia

    // Desglose para visibilidad/uso futuro (no afecta el headcount base).
    byShift: { type: Schema.Types.Mixed, default: {} },          // { 'Turno 1': n, 'Turno 2': n, ... }
    byPosition: { type: Schema.Types.Mixed, default: {} },        // { OPERARIO: n, HERRAMENTADOR: n, ... }

    // Cuando un mismo departamento alimenta varios nodos (p.ej. FUNDICION -> FA/FL),
    // el headcount se reparte y se marca para que el usuario lo revise/ajuste.
    shared: { type: Boolean, default: false },
    sharedWith: [{ type: String, trim: true }],

    source: { type: String, default: 'indusel.staffs' },
    status: { type: String, enum: STATUS, default: 'active', required: true },
    dateCreate: { type: String },
    dateUpdate: { type: String },
}, { collection: 'workforce' });

WorkforceSchema.index({ warehouseCode: 1 }, { unique: true });
WorkforceSchema.index({ area: 1 });
WorkforceSchema.index({ status: 1 });

WorkforceSchema.method('toJSON', function () {
    const { __v, ...object } = this.toObject();
    return object;
});

module.exports = model('Workforce', WorkforceSchema);
module.exports.STATUS = STATUS;
