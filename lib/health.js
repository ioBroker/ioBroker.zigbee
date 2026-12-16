'use strict';

/*
 * What the adapter reports to the system health of admin (message 'getHealth', common.supportedMessages.health).
 *
 * Only what the adapter already knows is reported, nothing is sent to the devices. A finding is a condition, not an
 * event: it is reported as long as it is true. What admin checks itself (instance not running, info.connection,
 * unreachable devices, low batteries) is not repeated here.
 */

// admin takes at most 20 findings of an instance
const MAX_FINDINGS = 20;

const SUPPORT_NEW_DEVICES = 'https://www.zigbee2mqtt.io/advanced/support-new-devices/01_support_new_devices.html';

const TEXTS = {
    interviewFailedTitle: {
        en: 'Devices whose interview failed',
        de: 'Geräte, deren Interview fehlgeschlagen ist',
        ru: 'Устройства, интервью которых не удалось',
        pt: 'Dispositivos cuja entrevista falhou',
        nl: 'Apparaten waarvan het interview is mislukt',
        fr: "Appareils dont l'interview a échoué",
        it: 'Dispositivi la cui intervista non è riuscita',
        es: 'Dispositivos cuya entrevista falló',
        pl: 'Urządzenia, których wywiad się nie powiódł',
        uk: 'Пристрої, інтервʼю яких не вдалося',
        'zh-cn': '询问失败的设备',
    },
    interviewFailed: {
        en: 'The interview of %s failed, so the device is not paired completely. Pair it again',
        de: 'Das Interview von %s ist fehlgeschlagen, das Gerät ist nicht vollständig angelernt. Lerne es neu an',
        ru: 'Интервью %s не удалось, поэтому устройство сопряжено не полностью. Выполните сопряжение заново',
        pt: 'A entrevista de %s falhou, por isso o dispositivo não está totalmente emparelhado. Emparelhe-o novamente',
        nl: 'Het interview van %s is mislukt, dus het apparaat is niet volledig gekoppeld. Koppel het opnieuw',
        fr: "L'interview de %s a échoué : l'appareil n'est pas complètement appairé. Appairez-le à nouveau",
        it: "L'intervista di %s non è riuscita, quindi il dispositivo non è associato completamente. Associalo di nuovo",
        es: 'La entrevista de %s falló, así que el dispositivo no está emparejado del todo. Vuelve a emparejarlo',
        pl: 'Wywiad z %s nie powiódł się, więc urządzenie nie jest w pełni sparowane. Sparuj je ponownie',
        uk: 'Інтервʼю %s не вдалося, тому пристрій сполучено не повністю. Сполучіть його заново',
        'zh-cn': '%s 的询问失败，设备未完全配对。请重新配对',
    },
    unsupportedTitle: {
        en: 'Devices that are not supported',
        de: 'Nicht unterstützte Geräte',
        ru: 'Неподдерживаемые устройства',
        pt: 'Dispositivos não suportados',
        nl: 'Niet-ondersteunde apparaten',
        fr: 'Appareils non pris en charge',
        it: 'Dispositivi non supportati',
        es: 'Dispositivos no compatibles',
        pl: 'Nieobsługiwane urządzenia',
        uk: 'Пристрої, що не підтримуються',
        'zh-cn': '不受支持的设备',
    },
    unsupported: {
        en: '%s is not supported: zigbee-herdsman-converters has no definition for the Zigbee model %s. An external converter can add one',
        de: '%s wird nicht unterstützt: zigbee-herdsman-converters hat keine Definition für das Zigbee-Modell %s. Ein externer Konverter kann eine hinzufügen',
        ru: '%s не поддерживается: в zigbee-herdsman-converters нет определения для модели Zigbee %s. Его можно добавить внешним конвертером',
        pt: '%s não é suportado: o zigbee-herdsman-converters não tem definição para o modelo Zigbee %s. Um conversor externo pode adicionar uma',
        nl: '%s wordt niet ondersteund: zigbee-herdsman-converters heeft geen definitie voor het Zigbee-model %s. Een externe converter kan er een toevoegen',
        fr: "%s n'est pas pris en charge : zigbee-herdsman-converters n'a pas de définition pour le modèle Zigbee %s. Un convertisseur externe peut en ajouter une",
        it: '%s non è supportato: zigbee-herdsman-converters non ha una definizione per il modello Zigbee %s. Un convertitore esterno può aggiungerne una',
        es: '%s no es compatible: zigbee-herdsman-converters no tiene una definición para el modelo Zigbee %s. Un convertidor externo puede añadir una',
        pl: '%s nie jest obsługiwane: zigbee-herdsman-converters nie ma definicji dla modelu Zigbee %s. Zewnętrzny konwerter może ją dodać',
        uk: '%s не підтримується: у zigbee-herdsman-converters немає визначення для моделі Zigbee %s. Його можна додати зовнішнім конвертером',
        'zh-cn': '不支持 %s：zigbee-herdsman-converters 中没有 Zigbee 型号 %s 的定义。可以通过外部转换器添加',
    },
    converterTitle: {
        en: 'External converters that cannot be loaded',
        de: 'Externe Konverter, die nicht geladen werden können',
        ru: 'Внешние конвертеры, которые не удаётся загрузить',
        pt: 'Conversores externos que não podem ser carregados',
        nl: 'Externe converters die niet kunnen worden geladen',
        fr: 'Convertisseurs externes impossibles à charger',
        it: 'Convertitori esterni che non possono essere caricati',
        es: 'Convertidores externos que no se pueden cargar',
        pl: 'Zewnętrzne konwertery, których nie można wczytać',
        uk: 'Зовнішні конвертери, які не вдається завантажити',
        'zh-cn': '无法加载的外部转换器',
    },
    converterNotFound: {
        en: 'The file %s of an external converter was not found',
        de: 'Die Datei %s eines externen Konverters wurde nicht gefunden',
        ru: 'Файл внешнего конвертера %s не найден',
        pt: 'O ficheiro %s de um conversor externo não foi encontrado',
        nl: 'Het bestand %s van een externe converter is niet gevonden',
        fr: "Le fichier %s d'un convertisseur externe est introuvable",
        it: 'Il file %s di un convertitore esterno non è stato trovato',
        es: 'No se encontró el archivo %s de un convertidor externo',
        pl: 'Nie znaleziono pliku %s zewnętrznego konwertera',
        uk: 'Файл зовнішнього конвертера %s не знайдено',
        'zh-cn': '未找到外部转换器文件 %s',
    },
    converterNoExport: {
        en: 'The external converter %s exports no definition: module.exports is missing',
        de: 'Der externe Konverter %s exportiert keine Definition: module.exports fehlt',
        ru: 'Внешний конвертер %s не экспортирует определение: отсутствует module.exports',
        pt: 'O conversor externo %s não exporta nenhuma definição: falta module.exports',
        nl: 'De externe converter %s exporteert geen definitie: module.exports ontbreekt',
        fr: "Le convertisseur externe %s n'exporte aucune définition : module.exports manque",
        it: 'Il convertitore esterno %s non esporta alcuna definizione: manca module.exports',
        es: 'El convertidor externo %s no exporta ninguna definición: falta module.exports',
        pl: 'Zewnętrzny konwerter %s nie eksportuje żadnej definicji: brak module.exports',
        uk: 'Зовнішній конвертер %s не експортує визначення: бракує module.exports',
        'zh-cn': '外部转换器 %s 没有导出任何定义：缺少 module.exports',
    },
    converterError: {
        en: 'The code of the external converter %s does not run: %s',
        de: 'Der Code des externen Konverters %s läuft nicht: %s',
        ru: 'Код внешнего конвертера %s не выполняется: %s',
        pt: 'O código do conversor externo %s não é executado: %s',
        nl: 'De code van de externe converter %s werkt niet: %s',
        fr: "Le code du convertisseur externe %s ne s'exécute pas : %s",
        it: 'Il codice del convertitore esterno %s non viene eseguito: %s',
        es: 'El código del convertidor externo %s no se ejecuta: %s',
        pl: 'Kod zewnętrznego konwertera %s nie działa: %s',
        uk: 'Код зовнішнього конвертера %s не виконується: %s',
        'zh-cn': '外部转换器 %s 的代码无法运行：%s',
    },
};

const CONVERTER_TEXTS = {
    notFound: TEXTS.converterNotFound,
    noExport: TEXTS.converterNoExport,
    error: TEXTS.converterError,
};

/**
 * Puts the values into the texts of all languages, one value per %s
 * @param {Record<string, string>} texts the texts with %s
 * @param {...string} values the values, in order
 * @returns {Record<string, string>} the texts with the values
 */
function fill(texts, ...values) {
    const result = {};
    for (const [lang, text] of Object.entries(texts)) {
        let i = 0;
        result[lang] = text.replace(/%s/g, () => String(values[i++] ?? ''));
    }
    return result;
}

/**
 * The findings of the adapter for the system health of admin, errors first
 * @param {object} input what the adapter knows
 * @param {Array<{id: string, label: string, modelID?: string, interviewState?: string, supported: boolean}>} [input.devices]
 *        the devices of the zigbee database without the coordinator and the disabled ones; id is the object ID
 * @param {Array<{file: string, kind: 'notFound' | 'noExport' | 'error', error?: string}>} [input.converterErrors]
 *        the external converters that could not be loaded at the start
 * @returns {Array<object>} the findings, at most 20
 */
function healthFindings(input) {
    const findings = [];

    for (const converter of input.converterErrors || []) {
        const texts = CONVERTER_TEXTS[converter.kind] || TEXTS.converterError;
        // the paths of the external converters are set in the settings of the instance (the default link)
        findings.push({
            check: 'externalConverterBroken',
            severity: 'error',
            lens: 'config',
            subject: converter.file,
            title: TEXTS.converterTitle,
            message: fill(texts, converter.file, converter.error || '?'),
        });
    }

    // pairing is done in the settings of the instance (the default link)
    for (const device of input.devices || []) {
        if (device.interviewState === 'FAILED') {
            findings.push({
                check: 'interviewFailed',
                severity: 'warning',
                lens: 'devices',
                subject: device.id,
                title: TEXTS.interviewFailedTitle,
                message: fill(TEXTS.interviewFailed, device.label),
            });
        }
    }

    for (const device of input.devices || []) {
        // a device in an interview has no definition yet
        if (device.interviewState === 'SUCCESSFUL' && !device.supported) {
            findings.push({
                check: 'unsupportedDevice',
                severity: 'info',
                lens: 'devices',
                subject: device.id,
                title: TEXTS.unsupportedTitle,
                message: fill(TEXTS.unsupported, device.label, device.modelID || '?'),
                link: SUPPORT_NEW_DEVICES,
            });
        }
    }

    return findings.slice(0, MAX_FINDINGS);
}

module.exports = { healthFindings };
