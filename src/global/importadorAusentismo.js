// src/global/importadorAusentismo.js
// -------------------------------------------------------------------
// Construye el snapshot de AUSENTISMO/DISPONIBILIDAD por nodo (coleccion absenteeism
// en la base prototype) a partir del MES de referencia en indusel:
//   absences (inasistencias), permissions (permisos), overtimes (extras),
//   entriesMarkings (marcaciones de ingreso).
//
// Disponibilidad = 1 - (dias inasistencia + dias-equiv permiso) / (headcount * dias habiles).
// Las extras se reportan aparte (no suben el factor). Las marcaciones validan (asistencia real).
//
// Uso:   NODE_ENV=dev node src/global/importadorAusentismo.js            (mes anterior por defecto)
//        NODE_ENV=dev node src/global/importadorAusentismo.js 05/2026    (mes especifico MM/YYYY)
// -------------------------------------------------------------------
const mongoose = require('mongoose');
const env = require('../utils/config');
const absenteeism = require('../process/model/absenteeism');
const { getDateTimeCO } = require('../utils/dateTime');
const { normDept, DEPT_TO_NODE, NODE_NAMES } = require('../process/helpers/productionNodes');

const STAFF_URL = process.env.STAFF_MONGO_URL || env.MONGO_URL.replace(/\/[^/]*$/, '/indusel');

// Jornada de una persona por dia (un turno). Para convertir permisos a persona-dia
// y dias perdidos a horas. Indusel ~7.5 h/turno.
const PERSON_SHIFT_HOURS = 7.5;

const pad2 = (x) => String(x).padStart(2, '0');

// Mes anterior al actual en 'MM/YYYY'.
const previousMonth = () => {
    const d = new Date();
    d.setDate(1);
    d.setMonth(d.getMonth() - 1);
    return `${pad2(d.getMonth() + 1)}/${d.getFullYear()}`;
};

// Dias habiles (Lun-Sab) de un mes 'MM/YYYY'.
const workingDaysInMonth = (mm, yyyy) => {
    const days = new Date(yyyy, mm, 0).getDate();
    let count = 0;
    for (let d = 1; d <= days; d++) {
        const wd = new Date(yyyy, mm - 1, d).getDay(); // 0=Dom..6=Sab
        if (wd >= 1 && wd <= 6) count += 1;
    }
    return count;
};

// Regex para "DD/MM/YYYY" que termina en "/MM/YYYY".
const monthRegex = (mm, yyyy) => new RegExp(`/${mm}/${yyyy}$`);

const splitInt = (total, k, i) => Math.floor(total / k) + (i < (total % k) ? 1 : 0);
const splitMap = (obj, k, i) => {
    const out = {};
    for (const [key, val] of Object.entries(obj || {})) {
        const v = splitInt(Number(val) || 0, k, i);
        if (v > 0) out[key] = v;
    }
    return out;
};

// "DD/MM/YYYY" + "HH:MM" -> Date (o null).
const parseDT = (dateStr, hourStr) => {
    if (!dateStr) return null;
    const [d, mo, y] = String(dateStr).trim().split('/').map(Number);
    if (!d || !mo || !y) return null;
    let hh = 0; let mi = 0;
    if (hourStr && /\d{1,2}:\d{2}/.test(hourStr)) { [hh, mi] = String(hourStr).trim().split(':').map(Number); }
    return new Date(y, mo - 1, d, hh || 0, mi || 0, 0, 0);
};

// Horas de un permiso, acotadas por jornada/dia (no se pierde mas de un turno por dia).
const permissionHours = (p) => {
    const start = parseDT(p.startDatePermission, p.startHourPeriod);
    const end = parseDT(p.endDatePermission || p.startDatePermission, p.endHourPeriod);
    if (!start || !end || end <= start) return 0;
    const dayStart = new Date(start.getFullYear(), start.getMonth(), start.getDate());
    const dayEnd = new Date(end.getFullYear(), end.getMonth(), end.getDate());
    const dayDiff = Math.round((dayEnd - dayStart) / 86400000);
    let hours = (end - start) / 3600000;
    const cap = (dayDiff + 1) * PERSON_SHIFT_HOURS;     // tope: dias abarcados * jornada
    if (dayDiff === 0) hours = Math.min(hours, PERSON_SHIFT_HOURS);
    return Math.max(0, Math.min(hours, cap));
};

const run = async () => {
    const arg = process.argv.slice(2).map((s) => s.trim()).filter(Boolean)[0];
    const period = /^\d{2}\/\d{4}$/.test(arg || '') ? arg : previousMonth();
    const [mm, yyyy] = period.split('/').map(Number);
    const dateCreate = getDateTimeCO();
    const rx = monthRegex(pad2(mm), yyyy);
    const workDays = workingDaysInMonth(mm, yyyy);

    console.log('Conectando a prototype:', env.MONGO_URL);
    await mongoose.connect(env.MONGO_URL);
    console.log('Conectando a indusel (RH):', STAFF_URL);
    const rh = await mongoose.createConnection(STAFF_URL).asPromise();

    console.log(`Mes de referencia: ${period} | dias habiles (Lun-Sab): ${workDays}`);

    // 0) Headcount operativo por nodo (desde el snapshot workforce en prototype).
    const wfRows = await mongoose.connection.collection('workforce')
        .find({ status: 'active' }, { projection: { warehouseCode: 1, headcount: 1, departments: 1 } }).toArray();
    const headByNode = {};
    for (const w of wfRows) headByNode[String(w.warehouseCode).toUpperCase()] = w.headcount || 0;

    // 1) Inasistencias por departamento (conteo + por tipo).
    const absAgg = await rh.collection('absences').aggregate([
        { $match: { area: 'PRODUCCION', absenceDate: rx } },
        { $group: { _id: { dept: '$departament', type: '$absenceType' }, n: { $sum: 1 } } },
    ]).toArray();

    // 2) Permisos por departamento (horas). Se excluyen rechazados/cancelados.
    const permDocs = await rh.collection('permissions').find(
        { area: 'PRODUCCION', startDatePermission: rx, status: { $nin: ['rechazado', 'cancelado'] } },
        { projection: { departament: 1, startDatePermission: 1, endDatePermission: 1, startHourPeriod: 1, endHourPeriod: 1 } },
    ).toArray();

    // 3) Extras por departamento (horas ejecutadas o, si no, programadas) + conteo.
    const otAgg = await rh.collection('overtimes').aggregate([
        { $match: { area: 'PRODUCCION', overtimeDate: rx } },
        { $unwind: '$employees' },
        {
            $group: {
                _id: '$departament',
                hours: { $sum: { $cond: [{ $gt: ['$employees.executedTotalHours', 0] }, '$employees.executedTotalHours', '$employees.scheduledTotalHours'] } },
                count: { $sum: 1 },
            },
        },
    ]).toArray();

    // 4) Marcaciones: persona-dia que marcaron ingreso, por departamento.
    const emAgg = await rh.collection('entriesMarkings').aggregate([
        { $match: { area: 'PRODUCCION', markingType: 'Ingreso', date: rx } },
        { $group: { _id: { dept: '$departament', doc: '$document', d: '$date' } } },
        { $group: { _id: '$_id.dept', personDays: { $sum: 1 } } },
    ]).toArray();

    await rh.close();

    // ---- Acumular por departamento ----
    const byDept = {};
    const ensure = (d) => (byDept[d] = byDept[d] || { absences: 0, byType: {}, permHours: 0, otHours: 0, otCount: 0, attendance: 0 });
    for (const r of absAgg) { const d = normDept(r._id.dept); const o = ensure(d); o.absences += r.n; if (r._id.type) o.byType[r._id.type] = (o.byType[r._id.type] || 0) + r.n; }
    for (const p of permDocs) { const o = ensure(normDept(p.departament)); o.permHours += permissionHours(p); }
    for (const r of otAgg) { const o = ensure(normDept(r._id)); o.otHours += Math.round((r.hours || 0) * 100) / 100; o.otCount += r.count; }
    for (const r of emAgg) { const o = ensure(normDept(r._id)); o.attendance += r.personDays; }

    // ---- Expandir departamento -> nodo(s) y AGREGAR por nodo ----
    const byNode = {};
    const unmapped = {};
    const add = (dst, src) => { for (const [k, v] of Object.entries(src)) dst[k] = (dst[k] || 0) + v; };
    for (const [dept, d] of Object.entries(byDept)) {
        const nodes = DEPT_TO_NODE[dept];
        if (!nodes) { unmapped[dept] = (d.absences + Math.round(d.permHours)); continue; }
        const k = nodes.length;
        nodes.forEach((code, i) => {
            if (!byNode[code]) {
                byNode[code] = {
                    warehouseCode: code, warehouseName: NODE_NAMES[code] || '', departments: [],
                    absenceDays: 0, byAbsenceType: {}, permissionHours: 0, overtimeHours: 0, overtimeCount: 0, attendancePersonDays: 0,
                };
            }
            const node = byNode[code];
            if (!node.departments.includes(dept)) node.departments.push(dept);
            node.absenceDays += splitInt(d.absences, k, i);
            add(node.byAbsenceType, splitMap(d.byType, k, i));
            node.permissionHours += Math.round((d.permHours / k) * 100) / 100;
            node.overtimeHours += Math.round((d.otHours / k) * 100) / 100;
            node.overtimeCount += splitInt(d.otCount, k, i);
            node.attendancePersonDays += splitInt(d.attendance, k, i);
        });
    }

    // ---- Calcular disponibilidad y armar docs ----
    const docs = Object.values(byNode).map((nd) => {
        const headcount = headByNode[nd.warehouseCode] || 0;
        const nominalPersonDays = headcount * workDays;
        const permissionDays = Math.round((nd.permissionHours / PERSON_SHIFT_HOURS) * 100) / 100;
        const lostPersonDays = Math.round((nd.absenceDays + permissionDays) * 100) / 100;
        const lostHours = Math.round(lostPersonDays * PERSON_SHIFT_HOURS * 100) / 100;
        let availability = 1;
        if (nominalPersonDays > 0) availability = Math.max(0.1, Math.min(1, 1 - lostPersonDays / nominalPersonDays));
        const peopleNotWorkingAvg = Math.round(headcount * (1 - availability) * 100) / 100;
        const attendanceRate = nominalPersonDays > 0 ? Math.round((nd.attendancePersonDays / nominalPersonDays) * 1000) / 1000 : null;
        const markingsVsReportedDelta = attendanceRate != null ? Math.round((attendanceRate - availability) * 1000) / 1000 : null;
        return {
            ...nd, area: 'PRODUCCION', periodMonth: period, workDays, headcount, nominalPersonDays,
            permissionDays, lostPersonDays, lostHours, availability, peopleNotWorkingAvg, attendanceRate, markingsVsReportedDelta,
        };
    });

    if (docs.length === 0) {
        console.log('No se generaron nodos de ausentismo. Revisa el mes o el mapeo.');
        await mongoose.disconnect();
        return;
    }

    const ops = docs.map((d) => ({
        updateOne: {
            filter: { warehouseCode: d.warehouseCode, periodMonth: d.periodMonth },
            update: { $set: { ...d, status: 'active', dateUpdate: dateCreate }, $setOnInsert: { dateCreate } },
            upsert: true,
        },
    }));
    const result = await absenteeism.bulkWrite(ops, { ordered: false });

    const totals = docs.reduce((a, d) => ({
        absence: a.absence + d.absenceDays, permDays: a.permDays + d.permissionDays,
        lostH: a.lostH + d.lostHours, notWork: a.notWork + d.peopleNotWorkingAvg,
    }), { absence: 0, permDays: 0, lostH: 0, notWork: 0 });

    console.log('\n-------------------------------------------------');
    console.log(`Nodos generados: ${docs.length} | nuevos: ${result.upsertedCount} | actualizados: ${result.modifiedCount}`);
    console.log(`Total mes: inasistencias ${totals.absence} dia(s) | permisos ${totals.permDays.toFixed(1)} dia(s) | horas perdidas ${totals.lostH.toFixed(0)} | personas/dia que no trabajan ${totals.notWork.toFixed(1)}`);
    console.log('\nPor nodo (code: disponibilidad | inasist | permH | extraH | no-trabajan/dia):');
    for (const d of [...docs].sort((a, b) => a.availability - b.availability)) {
        console.log(`  ${d.warehouseCode}\t${(d.availability * 100).toFixed(0)}%\tinas=${d.absenceDays}\tpermH=${d.permissionHours.toFixed(1)}\textraH=${d.overtimeHours.toFixed(1)}\tnoTrab/dia=${d.peopleNotWorkingAvg}\t${d.warehouseName}`);
    }
    if (Object.keys(unmapped).length) {
        console.log('\nDepartamentos SIN mapeo a nodo (no cargados):', Object.keys(unmapped).join(', '));
    }

    await mongoose.disconnect();
    console.log('\nDesconectado. Proceso terminado.');
};

run().catch(async (err) => {
    console.error('Fallo critico del importador de ausentismo:', err);
    try { await mongoose.disconnect(); } catch (_) { /* noop */ }
    process.exit(1);
});
