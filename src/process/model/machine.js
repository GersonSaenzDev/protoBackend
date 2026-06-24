// src/process/model/machine.js
// Catalogo de maquinas/estaciones que intervienen en cada nodo (bodega/area).
// Espeja el modelo induselMachines del ecosistema; el enlace con la estructura BOM
// es por centerCode <-> warehouseCode (BO)  o  centerName <-> warehouseName.
const { Schema, model } = require('mongoose');

const MachineSchema = new Schema({
    locationCode: { type: String, trim: true },                  // planta/ubicacion
    locationName: { type: String, trim: true },
    centerCode: { type: String, trim: true },                    // codigo de bodega/centro (= BO del BOM)
    centerName: { type: String, trim: true },                    // nombre de bodega/area (= Nombre Bodega)
    machineCode: { type: String, trim: true },                   // identificador de la maquina
    machineName: { type: String, trim: true },
    brand: { type: String, trim: true },
    type: { type: String, trim: true },
    model: { type: String, trim: true },
    // Capacidad operativa de la maquina. Numerica para poder sumar/ponderar
    // (piezas/hora o factor de estaciones en paralelo). Default 1 = una estacion.
    capacity: { type: Number, default: 1 },
    status: { type: Boolean, default: true },                    // activa/inactiva (false = fuera de servicio)
    // Disponibilidad por paradas/mantenimiento: fraccion de tiempo util (0..1).
    // 1 = sin paradas; 0.8 = pierde 20% del tiempo. Se combina con status.
    availability: { type: Number, default: 1 },
    inMaintenance: { type: Boolean, default: false },            // en mantenimiento programado/correctivo
    maintenanceNote: { type: String, trim: true },
    dateCreate: { type: String },
    dateUpdate: { type: String },
}, { collection: 'machines' });

MachineSchema.index({ machineCode: 1 }, { unique: true });
MachineSchema.index({ centerCode: 1, status: 1 });
MachineSchema.index({ centerName: 1, status: 1 });
MachineSchema.index({ type: 1 });

MachineSchema.method('toJSON', function () {
    const { __v, ...object } = this.toObject();
    return object;
});

module.exports = model('Machine', MachineSchema);
