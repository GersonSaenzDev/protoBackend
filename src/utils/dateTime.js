// src/utils/dateTime.js
// Helper minimo de fecha/hora para Colombia (America/Bogota, UTC-5) sin dependencias.
// Devuelve cadenas en el formato usado en toda la app: 'DD/MM/YYYY HH:MM'.

const pad = (n) => String(n).padStart(2, '0');

/**
 * Fecha-hora actual de Colombia en formato 'DD/MM/YYYY HH:MM'.
 * @returns {string}
 */
const getDateTimeCO = () => {
    // America/Bogota no tiene horario de verano: UTC-5 fijo.
    const now = new Date(Date.now() - 5 * 60 * 60 * 1000);
    const d = pad(now.getUTCDate());
    const m = pad(now.getUTCMonth() + 1);
    const y = now.getUTCFullYear();
    return `${d}/${m}/${y} ${pad(now.getUTCHours())}:${pad(now.getUTCMinutes())}`;
};

/**
 * Solo la fecha actual de Colombia en formato 'DD/MM/YYYY'.
 * @returns {string}
 */
const getDateCO = () => getDateTimeCO().split(' ')[0];

// -------------------------------------------------------------------
// Calendario laboral (para agendado hacia atras)
// -------------------------------------------------------------------

/** Parsea 'DD/MM/YYYY HH:MM' (o 'DD/MM/YYYY') a Date local. */
const parseDateTime = (s) => {
    const [datePart, timePart = '00:00'] = String(s).trim().split(/\s+/);
    const [d, m, y] = datePart.split('/').map(Number);
    const [hh, mm] = timePart.split(':').map(Number);
    return new Date(y, (m || 1) - 1, d || 1, hh || 0, mm || 0, 0, 0);
};

/** Formatea un Date a 'DD/MM/YYYY HH:MM'. */
const formatDateTime = (date) => `${pad(date.getDate())}/${pad(date.getMonth() + 1)}/${date.getFullYear()} ${pad(date.getHours())}:${pad(date.getMinutes())}`;

// Turnos por defecto de Indusel: T1 06:00-13:30 (7.5h) + T2 14:00-21:00 (7h) = 14.5h/dia.
const DEFAULT_SHIFTS = [
    { start: '06:00', end: '13:30' },
    { start: '14:00', end: '21:00' },
];

const hhmmToMin = (s) => {
    const [h, m] = String(s).split(':').map(Number);
    return (h || 0) * 60 + (m || 0);
};

const atMin = (date, minutes) => {
    const x = new Date(date);
    x.setHours(0, 0, 0, 0);
    return new Date(x.getTime() + minutes * 60000);
};

/**
 * Normaliza la config de calendario. Soporta turnos multiples (con descansos entre
 * ellos) ademas del modo simple (hoursPerDay + dayStartHour). Default: 2 turnos Indusel.
 *
 * @param {object} [cal] - { shifts:[{start:'HH:MM',end:'HH:MM'}], workDays:[...], hoursPerDay?, dayStartHour? }
 * @returns {{workDays:number[], shifts:{startMin:number,endMin:number}[], hoursPerDay:number}}
 */
const resolveCalendar = (cal = {}) => {
    const workDays = Array.isArray(cal.workDays) && cal.workDays.length ? cal.workDays : [1, 2, 3, 4, 5, 6];

    let shifts;
    if (Array.isArray(cal.shifts) && cal.shifts.length) {
        shifts = cal.shifts.map((s) => ({
            startMin: s.startMin !== undefined ? s.startMin : hhmmToMin(s.start),
            endMin: s.endMin !== undefined ? s.endMin : hhmmToMin(s.end),
        }));
    } else if (cal.hoursPerDay || cal.dayStartHour !== undefined) {
        // Modo simple: una sola jornada continua.
        const start = (cal.dayStartHour !== undefined ? Number(cal.dayStartHour) : 6) * 60;
        const dur = (Number(cal.hoursPerDay) > 0 ? Number(cal.hoursPerDay) : 8) * 60;
        shifts = [{ startMin: start, endMin: start + dur }];
    } else {
        shifts = DEFAULT_SHIFTS.map((s) => ({ startMin: hhmmToMin(s.start), endMin: hhmmToMin(s.end) }));
    }
    shifts.sort((a, b) => a.startMin - b.startMin);

    const hoursPerDay = shifts.reduce((acc, s) => acc + (s.endMin - s.startMin) / 60, 0);
    return { workDays, shifts, hoursPerDay };
};

/**
 * Resta `hours` horas HABILES a una fecha, respetando dias laborales y los turnos
 * (sin contar los descansos entre turnos). Para agendado hacia atras.
 *
 * @param {Date} endDate
 * @param {number} hours - horas habiles a restar (puede ser fraccional)
 * @param {object} [cal] - calendario (ver resolveCalendar)
 * @returns {Date}
 */
const subtractWorkingHours = (endDate, hours, cal) => {
    const c = resolveCalendar(cal);
    let remaining = Math.round((Number(hours) || 0) * 60); // minutos
    if (remaining <= 0) return new Date(endDate);

    let cur = new Date(endDate);
    const dayPtr = new Date(endDate);
    dayPtr.setHours(0, 0, 0, 0);

    // Camina dia por dia hacia atras; dentro de cada dia habil consume los turnos
    // de mas tarde a mas temprano, acotados por el cursor.
    for (let guard = 0; guard < 100000 && remaining > 0; guard++) {
        if (c.workDays.includes(dayPtr.getDay())) {
            const segs = c.shifts
                .map((s) => ({ start: atMin(dayPtr, s.startMin), end: atMin(dayPtr, s.endMin) }))
                .sort((a, b) => b.start - a.start); // descendente

            for (const seg of segs) {
                const upper = new Date(Math.min(cur.getTime(), seg.end.getTime())); // min(cursor, fin del turno)
                if (upper <= seg.start) continue;                 // turno completamente despues del cursor
                const avail = Math.round((upper - seg.start) / 60000);
                if (remaining <= avail) {
                    return new Date(upper.getTime() - remaining * 60000);
                }
                remaining -= avail;
            }
        }
        dayPtr.setDate(dayPtr.getDate() - 1);
        cur = atMin(dayPtr, 24 * 60); // tope alto; los turnos lo acotan
    }
    return cur;
};

/**
 * Suma `hours` horas HABILES a una fecha (mirror hacia adelante de subtractWorkingHours).
 * Respeta dias laborales y turnos. Para calcular la fecha de entrega mas temprana posible.
 *
 * @param {Date} startDate
 * @param {number} hours - horas habiles a sumar (puede ser fraccional)
 * @param {object} [cal]
 * @returns {Date}
 */
const addWorkingHours = (startDate, hours, cal) => {
    const c = resolveCalendar(cal);
    let remaining = Math.round((Number(hours) || 0) * 60); // minutos
    if (remaining <= 0) return new Date(startDate);

    let cur = new Date(startDate);
    const dayPtr = new Date(startDate);
    dayPtr.setHours(0, 0, 0, 0);

    // Camina dia por dia hacia adelante; dentro de cada dia consume los turnos de
    // mas temprano a mas tarde, acotados por el cursor (no contar tiempo ya pasado).
    for (let guard = 0; guard < 100000 && remaining > 0; guard++) {
        if (c.workDays.includes(dayPtr.getDay())) {
            const segs = c.shifts
                .map((s) => ({ start: atMin(dayPtr, s.startMin), end: atMin(dayPtr, s.endMin) }))
                .sort((a, b) => a.start - b.start); // ascendente

            for (const seg of segs) {
                const lower = new Date(Math.max(cur.getTime(), seg.start.getTime())); // max(cursor, inicio del turno)
                if (lower >= seg.end) continue;                 // turno completamente antes del cursor
                const avail = Math.round((seg.end - lower) / 60000);
                if (remaining <= avail) {
                    return new Date(lower.getTime() + remaining * 60000);
                }
                remaining -= avail;
            }
        }
        dayPtr.setDate(dayPtr.getDate() + 1);
        cur = atMin(dayPtr, 0); // arranca el siguiente dia desde 00:00; los turnos lo acotan
    }
    return cur;
};

/**
 * Cuenta las horas HABILES entre dos fechas (segun calendario laboral). Si end <= start
 * devuelve 0. Util para saber cuanto tiempo productivo hay entre hoy y la fecha objetivo.
 *
 * @param {Date} startDate
 * @param {Date} endDate
 * @param {object} [cal]
 * @returns {number} horas habiles (fraccionales)
 */
const workingHoursBetween = (startDate, endDate, cal) => {
    const c = resolveCalendar(cal);
    if (endDate <= startDate) return 0;

    let minutes = 0;
    const dayPtr = new Date(startDate);
    dayPtr.setHours(0, 0, 0, 0);

    for (let guard = 0; guard < 100000; guard++) {
        if (dayPtr > endDate) break;
        if (c.workDays.includes(dayPtr.getDay())) {
            for (const s of c.shifts) {
                const segStart = atMin(dayPtr, s.startMin);
                const segEnd = atMin(dayPtr, s.endMin);
                const lower = new Date(Math.max(segStart.getTime(), startDate.getTime()));
                const upper = new Date(Math.min(segEnd.getTime(), endDate.getTime()));
                if (upper > lower) minutes += (upper - lower) / 60000;
            }
        }
        dayPtr.setDate(dayPtr.getDate() + 1);
    }
    return Number((minutes / 60).toFixed(4));
};

module.exports = {
    getDateTimeCO,
    getDateCO,
    parseDateTime,
    formatDateTime,
    resolveCalendar,
    subtractWorkingHours,
    addWorkingHours,
    workingHoursBetween,
};
