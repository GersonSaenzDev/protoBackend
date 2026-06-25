// src/process/model/absenteeism.js
// -------------------------------------------------------------------
// Ausentismo / disponibilidad de MANO DE OBRA por nodo y mes de referencia.
// Origen: base 'indusel' (RH/biometria) -> colecciones absences, permissions,
// overtimes, entriesMarkings. El importador (importadorAusentismo.js) agrega el
// MES ANTERIOR al periodo de planeacion y lo guarda aqui (base prototype).
//
// Disponibilidad (factor 0..1) = 1 - (dias de inasistencia + dias-equivalentes de
// permiso) / (headcount * dias habiles del mes). Las EXTRAS se reportan aparte (no
// suben el factor). Las MARCACIONES se usan como validacion cruzada (asistencia real).
//
// Este factor alimenta el campo `availability` del makespan (capacidad * disponibilidad),
// igual que la disponibilidad de maquinas. Espeja machines/workforce/pieceTimes.
// -------------------------------------------------------------------
const { Schema, model } = require('mongoose');

const STATUS = ['active', 'inactive'];

const AbsenteeismSchema = new Schema({
    warehouseCode: { type: String, trim: true, required: true }, // nodo (= BO del BOM)
    warehouseName: { type: String, trim: true },
    area: { type: String, trim: true, default: 'PRODUCCION' },
    departments: [{ type: String, trim: true }],                  // departamentos de RH que alimentan el nodo
    periodMonth: { type: String, trim: true, required: true },    // 'MM/YYYY' mes de referencia

    // Base de calculo
    workDays: { type: Number, default: 0 },                      // dias habiles del mes (Lun-Sab)
    headcount: { type: Number, default: 0 },                     // operarios del nodo (desde workforce)
    nominalPersonDays: { type: Number, default: 0 },             // headcount * workDays

    // Tiempo perdido (lo que NO se trabaja)
    absenceDays: { type: Number, default: 0 },                   // inasistencias (persona-dia)
    permissionHours: { type: Number, default: 0 },               // horas de permisos
    permissionDays: { type: Number, default: 0 },                // permisos en persona-dia equivalentes
    lostPersonDays: { type: Number, default: 0 },                // absenceDays + permissionDays
    lostHours: { type: Number, default: 0 },                     // lostPersonDays * jornada-persona
    byAbsenceType: { type: Schema.Types.Mixed, default: {} },     // { EPS:n, Personal:n, ... }

    // Extras (informativo, no afecta el factor)
    overtimeHours: { type: Number, default: 0 },                 // horas extra (ejecutadas o programadas)
    overtimeCount: { type: Number, default: 0 },                 // registros de extra

    // Marcaciones (validacion cruzada)
    attendancePersonDays: { type: Number, default: 0 },          // persona-dia que marcaron ingreso
    attendanceRate: { type: Number, default: null },             // attendancePersonDays / nominalPersonDays
    markingsVsReportedDelta: { type: Number, default: null },    // attendanceRate - availability (>0: marcan mas de lo esperado)

    // Resultado
    availability: { type: Number, default: 1 },                  // factor 0..1 que entra al makespan
    peopleNotWorkingAvg: { type: Number, default: 0 },           // headcount * (1 - availability) (promedio/dia)

    source: { type: String, default: 'indusel' },
    status: { type: String, enum: STATUS, default: 'active', required: true },
    dateCreate: { type: String },
    dateUpdate: { type: String },
}, { collection: 'absenteeism' });

AbsenteeismSchema.index({ warehouseCode: 1, periodMonth: 1 }, { unique: true });
AbsenteeismSchema.index({ periodMonth: 1 });
AbsenteeismSchema.index({ status: 1 });

AbsenteeismSchema.method('toJSON', function () {
    const { __v, ...object } = this.toObject();
    return object;
});

module.exports = model('Absenteeism', AbsenteeismSchema);
module.exports.STATUS = STATUS;
