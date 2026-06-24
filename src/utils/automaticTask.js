// src/utils/automaticTask.js  Cambio de consecutivo para label.number al iniciar un nuevo mes

const cron = require('node-cron');
// Asumo que la ruta a tu modelo es esta, ajústala si es necesario
const labelControls = require('../production/labelControls/model/labelControls'); 
// Importamos los loggers desde el archivo separado
const { apploggerInfo, applogger } = require('./logger');
const { updateAllConsecutivesDAO } = require('../production/labelControls/dao/labelControls');

/**
 * Calcula el string base para el 'label.number' del *mes actual*.
 * @returns {string} - El nuevo 'label.number' base. Ej: "251200001"
 */
const getNextMonthLabelBase = () => {
    const now = new Date();
    
    // La tarea se ejecuta el día 1, así que 'now' es la fecha correcta para el reseteo.
    const year = now.getFullYear().toString().slice(-2);
    // Obtenemos el mes actual (sumamos 1 porque son 0-indexados)
    const month = (now.getMonth() + 1).toString().padStart(2, '0'); 
    const newCounter = '00001'; // El contador reseteado
    
    return `${year}${month}${newCounter}`;
};

/**
 * Tarea principal que resetea los contadores en la base de datos.
 */
const resetLabelCounters = async () => {
    const jobStartTime = new Date().toISOString();
    
    // 💡 LOG CAMBIADO
    apploggerInfo.info(`[CRON_START][${jobStartTime}] Iniciando tarea: Reseteo de contadores 'label.number'.`);
    
    try {
        const newLabelNumber = getNextMonthLabelBase();

        // 💡 LOG CAMBIADO
        apploggerInfo.info(`[CRON_PROCESS] El nuevo 'label.number' base para todos los documentos será: ${newLabelNumber}`);

        const result = await updateAllConsecutivesDAO(newLabelNumber);

        // 💡 LOG CAMBIADO
        console.log('Resultado de updateAllConsecutivesDAO:', result);

        // 💡 LOG CAMBIADO
        apploggerInfo.info(`[CRON_SUCCESS] Tarea completada. Documentos encontrados: ${result.matchedCount}. Documentos modificados: ${result.modifiedCount}`);
        
    } catch (error) {
        // 💡 LOG DE ERROR CAMBIADO
        applogger.error(`[CRON_ERROR] Error durante la tarea de reseteo de contadores: ${error.message}`, { 
            stack: error.stack 
        });
    }
};

/**
 * Inicia el planificador (scheduler) de la tarea.
 */
const startCounterResetJob = () => {
    // 💡 CRON STRING FINAL: Minuto 0, Hora 4 (04:00 AM), Día 1, de cualquier Mes
    // Esto asegura que el contador se resetea al inicio del nuevo mes 
    // y evita el RangeError.
    const cronSchedule = '0 4 1 * *'; // Minuto 0, Hora 4, Día 1, de cualquier Mes  

    cron.schedule(cronSchedule, resetLabelCounters, {
        scheduled: true,
        timezone: "America/Bogota" // Mantenemos tu zona horaria local
    });
    
    // 💡 LOG ACTUALIZADO
    apploggerInfo.info(`[SCHEDULER] Tarea 'resetLabelCounters' planificada: "${cronSchedule}" (Zona: America/Bogota)`);
};

// Exportamos solo las funciones de la tarea
module.exports = { 
    startCounterResetJob, 
    resetLabelCounters,
    getNextMonthLabelBase,
 };