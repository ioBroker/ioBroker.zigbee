'use strict';

/// nodeJS components
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');

/// ZHC utility functions
const zigbeeHerdsmanConvertersUtils = require('zigbee-herdsman-converters/lib/utils');

/// adapter defined functions and structures
const utils = require('./utils');
const { Zcl } = require('zigbee-herdsman');
const { devLabel } = require('./deviceLabel');
const modelDefinitions = require('./models');
const safeJsonStringify = require('./json');

const zbDeviceCommands = ['configure', 'reconfigure', 'interview', 'ota', 'startota', 'checkota', 'start_ota', 'check_ota'];
// need to globalize this
const allowClusters = [5, 6, 8, 768];

// A message of a supported device can arrive before the adapter has registered the device (model
// definition and objects): during the start, herdsman delivers messages while the devices are still being
// iterated, and right after an interview, before newDevice() is through. Such a message is dropped instead of
// being processed against a missing model - a device that reports now reports again.


class StatesController extends EventEmitter {
    constructor(adapter) {
        super();
        this.adapter = adapter;
        this.adapter.on('stateChange', this.onStateChange.bind(this));
        this.query_device_block = [];
        this.debugDevices = undefined;
        this.retTimeoutHandle = null;
        this.localConfig = adapter.localConfig;
        this.compositeData = {};
        this.cleanupRequired = false;
        this.timeoutHandleUpload = null;
        this.ImagesToDownload = [];
        this.debugMessages = { nodevice:{ in:[], out: []} };
        this.debugActive = true;
        this.deviceQueryBlock = [];
        this.stashedErrors = { knownUnknownModels : new Set() };
        this.clearStashedErrors();
        this.commonStates = {};
        this.stashErrorTimeout = adapter.config.stashErrorTimeout ?? 24;
        for (const s of modelDefinitions.commonStates) {
            this.commonStates[s.prop || s.id] = s;
        }
        this.bindingInfo = {};
        this.coordinatorIEEE = '0x0';
        // in-memory mirror of the device/group object names (id without namespace -> common.name),
        // so the default name is synchronously available for log labels (devLabel)
        //    this.cachedDeviceNames = new Map(); removed (AE - no in memory mirror needed)

        this.boundReads = {};

        // ieee addresses of the devices newDevice() / syncDeviceState(rebuild) has run for since the start
        this.registeredDevices = new Set();

        // this.delayedDeleteQueue = {};
    }

    info(message, data) {
        this.emit('log', 'info', message, data);
    }

    error(message, data) {
        this.emit('log', 'error', message, data);
    }

    debug(message, data) {
        this.emit('log', 'debug', message, data);
    }

    warn(message, data) {
        this.emit('log', 'warn', message, data);
    }

    sendError(error, message) {
        this.adapter.sendError(error, message);
    }

    getStashedErrors() {
        return this.stashedErrors;
    }

    clearStashedErrors() {
        this.stashedErrors.errors = {};
        this.stashedErrors.unknownModels = {},
        this.stashedErrors.knownUnknownModels.clear();
        this.stashedErrors.hasData = false;
        return this.stashedErrors;
    }

    resetKnownUnknownModels() {
        this.stashedErrors.unknownModels = {};
        this.stashedErrors.knownUnknownModels.clear();
    }

    debugMessagesById() {
        return this.debugMessages;
    }

    async clearModelDefinitions() {
        await modelDefinitions.clearModelDefinitions();
        // the models are registered again by syncDeviceState() - until then the messages of a device are dropped
        // like after the start
        this.registeredDevices.clear();
    }

    // True once newDevice() has run for the device of the entity. An unsupported device is never registered (its
    // messages hit the stash as before), a failed interview never gets a newDevice(), the coordinator has no
    // registration - none of them is held back.
    isDeviceRegistered(entity) {
        const device = entity.device;
        return !entity.mapped || device.type === 'Coordinator' || device.interviewState === 'FAILED' || this.registeredDevices.has(device.ieeeAddr);
    }

    // Called when newDevice() / syncDeviceState(rebuild) is through for the device, whether it succeeded or not -
    // otherwise a failed registration would drop the messages of the device until the next start.
    deviceRegistered(ieeeAddr) {
        this.registeredDevices.add(ieeeAddr);
    }

    // The device left the network: a device paired again is registered again before its messages are processed.
    forgetDevice(ieeeAddr) {
        this.registeredDevices.delete(ieeeAddr);
    }

    leaveDevice(ieeeAddr, model) {
        this.debug(`Leave device event: '${this.deviceLabel(ieeeAddr, model)}'`);
        if (ieeeAddr) {
            this.forgetDevice(ieeeAddr);
            const devId = utils.zbIdorIeeetoAdId(this, ieeeAddr, false);
            this.debug(`Delete device '${devId}' from iobroker.`);
            this.deleteObj(devId);
        }
    }

    announceDevice(ieeeAddr, model) {
        if (ieeeAddr) {
            const devId = utils.zbIdorIeeetoAdId(this, ieeeAddr, false);
        }
    }

    updateBindingInfo(bindingInfo) {
        this.bindingInfo = bindingInfo;
    }

    updateCoordinatorIEEE(ieee) {
        this.coordinatorIEEE = ieee ?? '0x0';
    }

    async saveBase64ToAdmin(base64Data, pathToAdminIcon) {
        const namespace = `${this.adapter.name}.admin`;
        this.adapter.fileExists(namespace, pathToAdminIcon, async (err,result) => {
            if (result) {
                this.info(`no need to save icon to ${pathToAdminIcon}`);
                return;
            }
            const msg = `Saving base64 Data to ${pathToAdminIcon}`
            try {
                const buffer = Buffer.from(base64Data, 'base64');
                this.adapter.writeFile( `${this.adapter.name}.admin`, pathToAdminIcon, buffer, (err) => {
                    if (err) {
                        this.warn(`${msg} -- failed: ${err?.message || 'no reason given'}`);
                        return;
                    }
                    this.debug(`${msg} -- success`);
                });
            }
            catch (err) {
                this.warn(`${msg} -- failed: ${err?.message || 'no reason given'}`)
            }
        });
        return;

    }

    async AddModelFromHerdsman(device, model) {
        const namespace = `${this.adapter.name}.admin`;
        const isLegacy = Boolean(this.localConfig.getModelOption(model, 'legacy'));
        const setupOptions = this.localConfig.getOptions(device.ieeeAddr, model);
        setupOptions.newCompositeMethod = true;
        if (model === undefined) {
            this.warn(`icon for undefined Device '${utils.zbIdorIeeetoAdId(this.adapter, device.ieeeAddr, false)}' not available. Check your devices.`);
            return;
        }

        const existingModelDesc = modelDefinitions.findModel(model, device.ieeeAddr, isLegacy);
        const modelDesc = existingModelDesc ? existingModelDesc : await modelDefinitions.addExposeToDevices(device, model, setupOptions, this);
        if (isLegacy) {
            // legacy model have their icons in the zigbee Adapter - no icon download needed.
            this.warn(`Trying to applying legacy definition for ${model} - ${modelDesc ? 'success.' : 'failed - no matching legacy model found'}`);
            return;
        }
        if (!modelDesc) return;

        const srcIcon = (modelDesc && modelDesc.icon ? modelDesc.icon : '');
        const model_modif = model.replace(/\//g, '-');
        const pathToAdminIcon = `img/${model_modif}.png`;

        if (srcIcon != '') {
            // source is a web address
            if (srcIcon.startsWith('http')) {
                // no await - this is supposed to be fire and forget for timing reasons
                this.downloadIconToAdmin(srcIcon, pathToAdminIcon);
                return;
            }
            // source is inline basee64F
            const base64Match = srcIcon.match(/data:image\/(.+);base64,/);
            if (base64Match) {
                this.warn(`base 64 Icon matched, trying to save it to disk as ${pathToAdminIcon}`);
                if (modelDesc) modelDesc.icon = pathToAdminIcon;
                // no await. This is supposed to be fire and forget for timing reasons
                this.saveBase64ToAdmin(base64Match[0], pathToAdminIcon);
                return;
            }
            // path is absolute
            modelDesc.icon = pathToAdminIcon;
            this.adapter.fileExists(namespace, pathToAdminIcon, async(err, result) => {
                if (result) {
                    this.debug(`icon ${modelDesc?.icon || 'unknown icon'} found - no copy needed`);
                    return;
                }
                // try 3 options for source file
                let src = srcIcon; // as given
                const locations=[];
                if (!fs.existsSync(src)) {
                    src = path.normalize(this.adapter.expandFileName(src));
                    locations.push(src);
                } // assumed relative to data folder
                if (!fs.existsSync(src)) {
                    locations.push(src);
                    src = path.normalize(this.adapter.expandFileName(path.basename(src)));
                } // filename relative to data folder
                if (!fs.existsSync(src)) {
                    locations.push(src);
                    src = path.normalize(this.adapter.expandFileName(path.join('img',path.basename(src))));
                } // img/<filename> relative to data folder
                if (!fs.existsSync(src)) {
                    this.warn(`Unable to copy icon from device definition, looked at ${locations.join(', ')} and ${src}`);
                    return;
                }
                fs.readFile(src, (err, data) => {
                    if (err) {
                        this.warn(`unable to read icon from ${src}: ${(err.message? err.message:' no message given')}`);
                        return modelDesc;
                    }
                    if (data) {
                        this.adapter.writeFile(namespace, pathToAdminIcon, data, (err) => {
                            if (err) {
                                this.error(`error writing file ${path}: ${err.message ? err.message : 'no reason given'}`);
                                return modelDesc;
                            }
                            this.debug('Updated image file ' + pathToAdminIcon);
                        });
                        return modelDesc;
                    }
                    this.error(`fs.readFile failed - neither error nor data is returned!`);
                });
            });
            return;

        }
        // no return value
    }

    async updateDebugDevices(debugDevices) {
        if (debugDevices != undefined)
            this.debugDevices = debugDevices;
        this.adapter.zbController.callExtensionMethod('setLocalVariable', ['debugDevices', this.debugDevices]);

    }

    async getDebugDevices(callback) {
        if (this.debugDevices === undefined) {
            this.debugDevices = [];
            const state = await this.adapter.getStateAsync(`${this.adapter.namespace}.info.debugmessages`);
            if (state) {
                if (typeof state.val === 'string' && state.val.length > 2) {
                    this.updateDebugDevices(state.val.split(';'));
                }
                this.info(`debug devices set to ${JSON.stringify(this.debugDevices)}`);
                if (callback) callback(this.debugDevices);
            }
        } else {
            this.updateDebugDevices();
            // this.info(`debug devices was already set to ${JSON.stringify(this.debugDevices)}`);
            callback(this.debugDevices)
        }
    }

    async toggleDeviceDebug(id) {
        const arr = /zigbee\.\d+\.([^.]+)/.exec(id);
        if (!arr) {
            this.warn(`unable to toggle debug for device ${id}: there was no matc (${JSON.stringify(arr)}) `);
            return this.debugDevices;
        }
        if (arr[1] === undefined) {
            this.warn(`unable to extract id from state ${id}`);
            return this.debugDevices;
        }
        const stateKey = arr[1];
        if (this.debugDevices === undefined) this.debugDevices = await this.getDebugDevices()
        const idx = this.debugDevices.indexOf(stateKey);
        if (idx < 0) this.debugDevices.push(stateKey);
        else this.debugDevices.splice(idx, 1);
        this.updateDebugDevices()
        await this.adapter.setStateAsync(`${this.adapter.namespace}.info.debugmessages`, this.debugDevices.join(';'), true);
        this.info('debug devices set to ' + JSON.stringify(this.debugDevices));
        return this.debugDevices;
    }

    checkDebugDevice(dev) {
        if (typeof dev != 'string' || dev == '') return false;
        if (this.debugDevices === undefined) {
            this.getDebugDevices();
        }
        else
        {
            for (const addressPart of this.debugDevices) {
                if (typeof dev === 'string' && dev.includes(addressPart)) {
                    return true;
                }
            }
        }
        return false;
    }

    async onStateChange(id, state) {
        if (!this.adapter.zbController || !this.adapter.zbController.connected()) {
            return;
        }
        if (id.includes('logLevel')) {
            if (state) this.adapter.updateDebugLevel(state.val);
        }
        const debugId = Date.now();
        if (state && !state.ack) {
            if (id.endsWith('pairingCountdown') || id.endsWith('pairingMessage') || id.endsWith('connection')) {
                return;
            }
            if (id.endsWith('debugmessages')) {
                if (typeof state.val === 'string' && state.val.length > 2) {
                    this.debugDevices = state.val.split(';');
                } else {
                    this.debugDevices = [];
                }
                this.updateDebugDevices();
                this.info('debug devices set to ' + JSON.stringify(this.debugDevices));
                return;
            }

            const devId = utils.getAdId(this.adapter, id); // iobroker device id
            const deviceId = utils.getZbId(id); // zigbee device id

            if (this.checkDebugDevice(id)) {
                const message = `User state change of state ${id} with value ${state.val} (ack: ${state.ack}) from ${state.from}`;
                this.emit('device_debug', { ID:debugId, data: { ID: deviceId, flag:'01' }, message:message});
            } else
                if (this.debugActive) this.debug(`User stateChange ${id} ${JSON.stringify(state)}`);
            const arr = /zigbee\.\d+\.[^.]+\.(\S+)/.exec(id);
            if (arr == null) {
                this.debug(`unable to extract id from state ${id}`);
                return;
            }
            const stateKey = arr[1];
            const obj = await this.adapter.getObjectAsync(devId);
            if (obj) {
                const model = obj.common.type ?? 'unknown';
                if (model === 'unknown' && stateKey != 'send_payload' ) {
                    return;
                }
                if (obj.common?.deactivated) {
                    if (this.debugActive) this.debug('State Change detected on deactivated Device - ignored');
                    return;
                }

                this.collectOptions(id.split('.')[2], model, true,  options =>
                    this.publishFromState(deviceId, model, stateKey, state, options, debugId));
            }
        }
    }

    async collectOptions(devId, model, getOptionStates, callback) {
        try {
            const result = this.localConfig.getOptions(devId, model);
            if (!getOptionStates) {
                callback(result);
                return;
            }
            // find model states for options and get it values.
            const devStates = await this.getDevStates('0x' + devId, model);
            if (devStates == null || devStates == undefined || devStates.states == null || devStates.states == undefined) {
                callback(result);
                return;
            }

            const states = devStates.states.filter(statedesc => statedesc.isOption || statedesc.inOptions);
            if (states == null || states == undefined) {
                callback(result);
                return;
            }
            let cnt = 0;
            try {
                const len = states.length;
                states.forEach(statedesc => {
                    const id = `${this.adapter.namespace}.${devId}.${statedesc.id}`;
                    this.adapter.getState(id, (err, state) => {
                        cnt = cnt + 1;
                        if (!err && state) {
                            this.debug(`collect options for '${this.deviceLabel(devId, model)}':  ${JSON.stringify(result)}`);
                            result[statedesc.id] = statedesc.setter ?  statedesc.setter(state.val) : state.val;
                        }
                        if (cnt === len) {
                            callback(result);
                        }
                    });
                });
                if (!len) {
                    callback(result);
                }
            } catch (error) {
                this.sendError(error);
                this.error(`Error collectOptions for '${this.deviceLabel(devId, model)}'. Error: ${error.stack}`);
            }
        }
        catch (error) {
            this.error(`Error in collectOptions for '${this.deviceLabel(devId, model)}' , ${model} : ${error && error.message ? error.message : 'no message given'}`);
            callback({});

        }
    }

    async getDevStates(deviceId, model) {
        try {
            let states = [];
            // if i know the model is unknown, dont keep searching.
            if (this.stashedErrors.knownUnknownModels.has(model)) return { states: modelDefinitions.commonStates };
            switch (model) {
                case 'group': return { states: modelDefinitions.groupStates };
                case 'Coordinator': return { states: {} }
                default: {
                    const stateModel = modelDefinitions.findModel(model, utils.adIdtoZbIdorIeee(this.adapter,deviceId), this.localConfig.getModelOption(model, 'legacy', false));
                    if (!stateModel) {
                        // try to get the model from the exposes
                        this.stashUnknownModel(`getDevStates:${deviceId}`,`Model "${model}" not found for Device ${deviceId}`);
                        states = modelDefinitions.commonStates;
                    } else {
                        states = modelDefinitions.commonStates.concat([...stateModel.states]);
                    }
                    if (typeof states === 'function' && !states.prototype) {
                        const entity = await this.adapter.zbController.resolveEntity(deviceId);
                        if (entity) {
                            states = states(entity);
                        }
                    }
                    return {states, stateModel};
                }
            }
        } catch (error) {
            this.sendError(error);
            this.error(`Error getDevStates for '${this.deviceLabel(deviceId, model)}'. Error: ${error.stack}`);
        }
    }

    stashErrors(key, msg, error) {
        try {
            const now = Date.now();
            const message = (this.stashErrorTimeout > 0) ? `${msg} - suppressed for the next ${this.stashErrorTimeout} hours` : `${msg} - suppressed until adapter restart`;
            if (!this.stashedErrors.errors.hasOwnProperty(key))
            {
                if (error) this.error(message); else this.warn(message);
                this.stashedErrors.errors[key] = { message:msg, ts:[Date.now()], count: 1, error:error , timeout:this.stashErrorTimeout > 0 ? `${this.stashErrorTimeout} hr(s)` : `adapter restart`};
            }
            else {
                if (this.stashErrorTimeout && (now - this.stashedErrors.errors[key].ts[0]) > this.stashErrorTimeout * 3600000) {
                    this.clearStashedErrors(); // clear all errors older than the timeout
                    if (error) this.error(message); else this.warn(message);
                    this.stashedErrors.errors[key] = { message:msg, ts:[Date.now()], count: 1, error:error, timeout:this.stashErrorTimeout > 0 ? `${this.stashErrorTimeout} hr(s)` : `adapter restart` };
                } else {
                    if (this.stashedErrors.errors[key].ts.length < 2)
                        this.stashedErrors.errors[key].ts.push(Date.now());
                    else
                        this.stashedErrors.errors[key].ts[1]=Date.now();
                    this.stashedErrors.errors[key].count++;
                }
            }
            this.stashedErrors.hasData = true;
            this.adapter.setState('info.lasterror', JSON.stringify({ error: key, data:this.stashedErrors.errors[key]}), true)
        }
        catch { /* intentionally empty - this should never throw */ }
    }

    // Drop a stashed error once its cause is resolved (e.g. a send to the device succeeded
    // again), so the next occurrence is logged as a fresh error instead of silently counting.
    unstashError(key) {
        try {
            if (this.stashedErrors.errors.hasOwnProperty(key)) {
                delete this.stashedErrors.errors[key];
                this.stashedErrors.hasData = Object.keys(this.stashedErrors.errors).length > 0 || Object.keys(this.stashedErrors.unknownModels).length > 0;
            }
        }
        catch { /* */ }
    }

    stashUnknownModel(model, msg) {
        try {
            if (!this.stashedErrors.unknownModels.hasOwnProperty(model)) {
                this.stashedErrors.unknownModels[model] = { message:msg, ts:[Date.now()], count: 1, error:true };
                this.error(`Unknown ${model}: ${msg}`)
            }
            else {
                if (this.stashedErrors.unknownModels[model].count == 1) this.stashedErrors.unknownModels[model].ts.push(Date.now());
                else
                    this.stashedErrors.unknownModels[model].ts[1] = Date.now();
                this.stashedErrors.unknownModels[model].count++;
            }
            this.stashedErrors.hasData = true;
            this.adapter.setState('info.lasterror', JSON.stringify({ model: model, data:this.stashedErrors.unknownModels[model]}), true)
            return this.stashedErrors.unknownModels[model].count;
        }
        catch { return -1 }
    }

    async triggerComposite(_deviceId, stateDesc, interactive, stateDefinitions) {
        const deviceId = typeof _deviceId === 'string' ? _deviceId.replace('0x', '') : `group_${_deviceId}`;
        const idParts = stateDesc.id.split('.').slice(-2);
        const key = `${deviceId}.${idParts[0]}`;
        if (this.compositeData[key] == undefined)
            this.compositeData[key] = {triggers: [stateDesc.id], stateDefinitions:stateDefinitions.filter((d) => d.compositeKey == stateDesc.compositeKey)};
        else this.compositeData[key].triggers.push(stateDesc.id);
        //this.compositeData[key].stateDefinitions = stateDefinitions;
        const handle = this.compositeData[key].handle;
        const factor = (interactive ? 10 : 1);
        if (handle) this.adapter.clearTimeout(handle);
        this.compositeData[key].handle = this.adapter.setTimeout(async () => {
            for (const trigger of this.compositeData[key].triggers) {
                this.emit('acknowledge_state', deviceId, undefined, { id:trigger} , undefined );
            }
            const sD = this.compositeData[key].stateDefinitions;
            delete this.compositeData[key];
            const parts = stateDesc.id.split('.');
            parts.pop();
            const components = {};

            for (const stateDef of sD) {
                const state = await this.adapter.getState(`${deviceId}.${stateDef.id}`);
                if (state) {
                    if (stateDef.setter)
                        components[stateDef.id.split('.').pop()] = stateDef.setter(state?.val);
                    else
                        components[stateDef.id.split('.').pop()] = state?.val;}
            }
            this.adapter.setState(`${deviceId}.${stateDesc.compositeState}`, JSON.stringify(components));

            /* this.adapter.getStatesOf(deviceId, parts.join('.'),async (err,states) => {
                if (!err && states) {
                    const components = {};
                    for (const stateobj of states) {
                        const ckey = stateobj._id.split('.').pop();
                        const state = await this.adapter.getState(stateobj._id);
                        if (state && state.val != undefined) {
                            components[ckey] = state.val;
                        }
                    }
                    this.adapter.setState(`${deviceId}.${stateDesc.compositeState}`, JSON.stringify(components));
                }
            })
            */
        }, (stateDesc.compositeTimeout ? stateDesc.compositeTimeout : 100) * factor);
    }


    handleLinkedFunctResult(lfArr, devId, state) {
        if (this.handleOption(devId, state.stateDesc)) return;
        lfArr.push(state);
    }

    parseOption(val) {
        if (val === undefined || val === null) return {};
        if (!Array.isArray(val)) {
            try {
                const valObj = JSON.parse(val);
                return valObj;
            }
            catch { /* */ }
            if (typeof val =='object') return val;
        }
        if (typeof val === 'string')
        {
            const keys = val.split(/[,;]/);
            const rv = {};
            for (const k of keys) {
                const parts = k.split(/[:|]/);
                const key = parts[0].trim();
                if (key.length)
                    rv[key] = parts.length > 1 ? parts[1].trim() : null;
            }
            return rv;
        }
        this.warn(`illegal option ${JSON.stringify(val)}`)
        return {};
    }

    async handleStateResend(entity, end_with_device_query) {
        const debugID = Date.now();
        const deviceId = entity.device.ieeeAddr;
        const model = entity.mapped?.model || '';
        const states = this.parseOption(entity.options.resend_states);
        if (end_with_device_query) states.end_with_device_query = true;
        await this.publishFromStates(deviceId, model, states, entity.options, debugID);
    }

    async publishFromStates(deviceId, model, stateIDs, options, debugID) {
        const adId = utils.zbIdorIeeetoAdId(this.adapter, deviceId, true);
        for (const stateID of Object.keys(stateIDs).sort((a,b) => {if (a=='device_query' || a=='state') return (b=='device_query' ? -1 : 1); else return a.localeCompare(b)})) {
            const state = await this.adapter.getStateAsync(`${adId}.${stateID}`);
            if (state && state.hasOwnProperty('val')) {
                if (stateIDs[stateID]!= null) state.val = stateIDs[stateID];
                await this.publishFromState(deviceId, model, stateID, state, options, debugID)
            }
        }

    }

    async publishFromState(deviceId, model, stateKey, state, options, debugID) {
        if (this.debugActive) this.debug(`Change state '${stateKey}' at device '${this.deviceLabel(deviceId, model)}' type '${model}'`);
        const has_elevated_debug = this.checkDebugDevice(typeof deviceId == 'number' ? `group_${deviceId}` : deviceId);

        if (has_elevated_debug)  {
            const message = (`Change state '${stateKey}' at device '${this.deviceLabel(deviceId, model)}' type '${model}'`);
            this.emit('device_debug', { ID:debugID, data: { ID: deviceId, model: model, flag:'02', IO:false }, message:message});
        }

        const devStates = await this.getDevStates(deviceId, model);
        if (!devStates) {
            if (has_elevated_debug) {
                const message = (`no device states for device '${utils.zbIdorIeeetoAdId(this.adapter, deviceId, false)}' type '${model}'`);
                this.emit('device_debug', { ID:debugID, data: { error: 'NOSTATES' , IO:false }, message:message});
            }
            return;
        }
        const stateDesc = devStates.states.find(statedesc => stateKey === statedesc.id);
        const stateModel = devStates.stateModel;
        if (!stateDesc) {
            const message = (`No state available for device '${utils.zbIdorIeeetoAdId(this.adapter, deviceId, false)}' type '${model}' with key '${stateKey}'`);
            if (has_elevated_debug) this.emit('device_debug', { ID:debugID, data: { states:[{id:state.ID, value:'unknown', payload:'unknown'}], error: 'NOSTKEY' , IO:false }, message:message});
            return;
        }

        const value = state.val;
        if (value === null || value === undefined || value === '') {
            if (has_elevated_debug) {
                const message = (`no value for device '${utils.zbIdorIeeetoAdId(this.adapter, deviceId, false)}' type '${model}'`);
                this.emit('device_debug', { ID:debugID, data: { states:[{id:state.ID, value:'--', payload:'error', ep:stateDesc.epname}],error: 'NOVAL1' , IO:false }, message:message});
            }
            return;
        }

        // send_payload can never be a linked state !;
        if (stateDesc.id === 'send_payload') {
            if (zbDeviceCommands.includes(value.toLowerCase())) {
                this.emit('zb_devicecommand', value.toLowerCase(), deviceId, stateDesc);
            } else {
                try {
                    const json_value = JSON.parse(value);
                    const payload = {device: deviceId.replace('0x', ''), payload: json_value, model:model, stateModel:stateModel, acknowledge:true, options:options};
                    if (has_elevated_debug) this.emit('device_debug', { ID:debugID, data: { flag: '04' ,payload:value ,states:[{id:stateDesc.id, value:json_value, payload:'none'}], IO:false }});
                    if (Array.isArray(json_value.read)) {
                        for (const item of json_value.read) {
                            try {
                                this.emit('send_payload',{device: deviceId.replace('0x', ''), payload: {read: item}, model:model, stateModel:stateModel, acknowledge:true}, debugID, has_elevated_debug);
                            }
                            catch (error) {
                                if (has_elevated_debug) this.emit('device_debug', { ID:debugID, data: { error: 'EXSEND' ,states:[{id:stateDesc.id, value:value, payload:error.message}], IO:false }, message:error.message});
                                else this.error(error.message);
                            }
                        }
                    }
                    else {
                        this.emit('send_payload', payload, debugID, has_elevated_debug);
                    }
                } catch (error) {
                    const message = `send_payload: error sending ${value}: ${error.message}`;
                    if (has_elevated_debug) this.emit('device_debug', { ID:debugID, data: { error: 'EXSEND' ,states:[{id:stateDesc.id, value:value, payload:error.message}], IO:false }, message:message});
                    else this.error(message);
                    return;
                }
            }
            return;
        }

        if (stateDesc.id === 'device_query') {
            const interactive = (state.from?.includes('.admin') ?? false);
            if (!interactive && this.deviceQueryBlock.includes(deviceId)) {
                this.warn(`device_query blocked due to excessive triggering - retrigger > 10 seconds after previous trigger has completed.`);
                return;
            }
            this.deviceQueryBlock.push(deviceId);
            const id = deviceId;
            this.emit('device_query', deviceId, debugID, has_elevated_debug, (devId) =>{
                this.adapter.setTimeout(() => { const idx = this.deviceQueryBlock.indexOf(id);
                    if (idx > -1) this.deviceQueryBlock.splice(idx);
                }, 10000)

            } )
            return;
        }

        // composite states can never be linked states;
        if (stateDesc.compositeState && stateDesc.compositeTimeout) {
            this.triggerComposite(deviceId, stateDesc, (state.from?.includes('.admin.') ?? false), devStates.states);
            return;
        }

        const stateList = [{stateDesc: stateDesc, value: value, index: 0, timeout: 0, source:state.from}];

        if (stateModel?.linkedStates) {
            stateModel.linkedStates.forEach(linkedFunct => {
                try {
                    if (typeof linkedFunct === 'function') {
                        const res = linkedFunct(stateDesc, value, options, this.adapter.config.disableQueue);
                        if (res) {
                            if (res.hasOwnProperty('stateDesc')) { // we got a single state back
                                if (! res.stateDesc.isOption) stateList.push(res);
                            }
                            else {
                                res.forEach((ls) => { if (!ls.stateDesc.isOption) stateList.push(ls)} );
                            }
                        }
                    } else {
                        this.warn(`publish from State - LinkedState is not a function ${JSON.stringify(linkedFunct)}`);
                    }
                } catch (e) {
                    this.sendError(e);
                    if (has_elevated_debug) this.emit('device_debug', { ID:debugID, data: { states:[{id:state.ID, value:state.val, payload:'unknown'}], error: 'EXLINK' , IO:false }});
                    this.error('Exception caught in publishfromstate: ' + (e && e.message ? e.message : 'no error message given'));
                }

            });
            // sort by index
            stateList.sort((a, b) => a.index - b.index);
        }

        // holds the states for read after write requests
        let readAfterWriteStates = [];
        if (stateModel?.readAfterWriteStates) {
            stateModel.readAfterWriteStates.forEach((readAfterWriteStateDesc) =>
                readAfterWriteStates = readAfterWriteStates.concat(readAfterWriteStateDesc.id));
        }

        if (stateList.length > 0)
            this.emit('changed', deviceId, model, stateModel, stateList, options, debugID, has_elevated_debug );
    }

    async renameDevice(id, newName) {
        const stateId = id.replace(`${this.adapter.namespace}.`, '')
        const obj = await this.adapter.getObjectAsync(id);
        if (newName == null || newName == undefined) newName = '';
        let objName = newName;
        if (newName.length < 1 || newName == obj.common.type) {
            objName = (obj.common.type == 'group' ? stateId.replace('_',' ') : obj.common.type);
        }
        this.localConfig.updateDeviceName(stateId, newName);
        //this.cacheDeviceName(stateId, objName);
        if (this.debugActive) this.debug('rename device: newname ~' + newName + '~ objName ~' + objName + '~')
        this.adapter.extendObject(id, {common: {name: objName}});
    }

    verifyDeviceName(id, model, name) {
        // default-name chain: explicit name from the caller -> cached object name (matches what
        // the admin shows, includes group names) -> the model as last resort (no object yet)
        return this.localConfig.NameForId(id, model, name ?? model ?? id);
    }

    // Prime the device name cache from the adapter's own device/group objects. Called once on
    // startup (before the zigbee subsystem starts logging), so devLabel resolves the default
    // name (usually the model, see updateDev) even for log lines which only have the ieee in
    // scope. The cache is kept up to date by updateDev / renameDevice / syncGroups / deleteObj.
    async loadDeviceNameCache() {
        this.localConfig = this.adapter.localConfig;
        /*
        try {
            const devices = await this.adapter.getDevicesAsync();
            for (const device of devices) {
                this.cacheDeviceName(device._id.replace(`${this.adapter.namespace}.`, ''), device.common ? device.common.name : undefined);
            }
        } catch (error) {
            this.warn(`unable to load the device names: ${error && error.message ? error.message : 'no reason given'}`);
        }
        */
        this.stashErrorTimeout = this.adapter.config.stashErrorTimeout;
    }

    // Store the name written to a device/group object (id without namespace). Non-string or
    // empty names are ignored - the cache only mirrors real object names.
    /*
    cacheDeviceName(id, name) {
        if (typeof id === 'string' && id.length > 0 && typeof name === 'string' && name.length > 0) {
            this.cachedDeviceNames.set(id, name);
        }
    }
    */

    // Log label for a device: user-assigned name if set, otherwise the id/address.
    deviceLabel(idOrIeee, model) {
        return devLabel(this.adapter, idOrIeee, model);
    }


    setDeviceActivated(id, inActive) {
        this.adapter.extendObject(id, {common: {deactivated: inActive, color:inActive ? '#888888' : null, statusStates: inActive ? null : {onlineId:`${id}.available`} }});
    }

    async getDeviceActivated(id) {

        const obj = await this.adapter.getObject(id);
        return (obj?.common?.deactivated === false);
    }

    storeDeviceName(id, name) {
        return this.localConfig.updateDeviceName(id, name);
    }


    async deleteObj(devId) {
        const options = { recursive:true };
        try {
            await this.adapter.delObjectAsync(devId,options);
            //this.cachedDeviceNames.delete(devId);
            return {status:true};
        } catch (error) {
            // no devLabel here: devId can be any object path (e.g. a state id from
            // deleteOrphanedDeviceStates) and the message is about the object, not the device
            this.adapter.log.warn(`Cannot delete Object '${devId}': ${error && error.message ? error.message : 'without error message'}`);
            return { status:false, message: `Cannot delete Object ${devId}: ${error && error.message ? error.message : 'without error message'}`};
        }
    }

    async checkIfModelUpdate(entity) {
        const model = entity.mapped ? entity.mapped.model : entity.device.modelID;
        const device = entity.device;
        const devId = utils.zbIdorIeeetoAdId(this.adapter, device.ieeeAddr, false);

        const obj = await this.adapter.getObjectAsync(devId);
        if (obj && obj.common?.type !== model) {
            await this.updateDev(devId, entity.name, model);
            await this.syncDevStates(device, model);
            await this.deleteOrphanedDeviceStates(device.ieeeAddr, model,false, () => {}, true);
        }
        return obj?.native?.meta ?? {};
    }


    async deleteOrphanedDeviceStates(ieeeAddr, model, force, callback, markOnly) {
        const devStates = await this.getDevStates(ieeeAddr, model);
        const commonStates = modelDefinitions.commonStates || [];
        const devId = utils.zbIdorIeeetoAdId(this.adapter, ieeeAddr, false);
        const messages = [];
        this.adapter.getStatesOf(devId, (err, states) => {
            if (!err && states) {
                states.forEach((state) => {
                    let statename = state._id;
                    const arr = /zigbee\.\d+\.[^.]+\.(\S+)/.exec(statename);
                    if (!arr) {
                        if (this.debugActive) this.debug(`unable to extract id from state ${statename}`);
                        const idx = statename.lastIndexOf('.');
                        if (idx > -1) {
                            statename = statename.slice(idx + 1);
                        }
                    } else {
                        statename = arr[1];
                    }
                    if (commonStates.find(statedesc => statename === statedesc.id) === undefined &&
                        devStates.states.find(statedesc => statename === statedesc?.id) === undefined
                    ) {
                        this.cleanupRequired |= markOnly;
                        if (state.common.hasOwnProperty('custom') && !force && !markOnly) {
                            messages.push(`keeping disconnected state ${JSON.stringify(statename)} of '${devId}' `)
                            this.info(`keeping disconnected state ${JSON.stringify(statename)} of '${devId}' `);
                            this.cleanupRequired = true;
                        } else {
                            if (markOnly) {
                                this.adapter.extendObjectAsync(devId.concat('.',statename), {common: {color:'#E67E22'}})

                            }
                            else
                            {
                                try {
                                    this.info(`deleting disconnected state ${JSON.stringify(statename)} of '${devId}' `);
                                    messages.push(`deleting disconnected state ${JSON.stringify(statename)} of '${devId}' `);
                                    this.deleteObj(devId.concat('.',statename));
                                }
                                catch (error) {
                                    //messages.push(`ERROR: failed to delete state ${JSON.stringify(statename)} of '${this.devLabel(devId)}' `)
                                }
                            }
                        }
                    } else {
                        if (!markOnly) {
                            if (this.debugActive) this.debug(`keeping connected state ${JSON.stringify(statename)} of  '${devId}' `);
                            messages.push(`keeping connected state ${JSON.stringify(statename)} of  '${devId}' `);
                        }
                    }
                });
            }
            if (callback) callback(messages);
        });
    }

    updateStateWithTimeout(dev_id, name, value, common, timeout, outValue) {
        this.updateState(dev_id, name, value, common);
        this.adapter.setTimeout(() => this.updateState(dev_id, name, outValue, common), timeout);
    }

    deepCompare(item1, item2) {
        if (typeof item1 != typeof item2) return false; // different object, definitely different.
        switch (typeof item1) {
            case 'boolean':
            case 'number':
            case 'string': return item1 === item2;
            case 'object':
                if (!item1 || !item2) {
                    if (!item1 && !item2) return true;
                    return false;
                }
                for (const key of Object.keys(item1)) {
                    if (!this.deepCompare(item1[key],item2[key])) return false;
                }
                return true;
            case 'function':
                return true; // functions are always considere equal
        }
    }

    async updateState(devId, name, value, common, native) {
        const new_native = native ?? {};
        const new_common = {name: name, color:null};
        const stateId = devId + '.' + name;
        if (common && typeof common === 'object') {
            for (const key in common) {
                if (common[key] !== undefined) new_common[key] = common[key];
            }
        }

        const stobj = await this.adapter.getObjectAsync(stateId);
        // the device object is only needed to check that the device exists - an existing state object implies that
        const devObj = stobj || await this.adapter.getObjectAsync(devId);
        const type = (stobj?.common?.type) ? stobj.common.type : new_common.type;
        // first check value
        if (value !== undefined && type === 'number') {
            const minval = parseFloat(stobj?.common ? stobj.common.min : new_common.min);
            const maxval = parseFloat(stobj?.common ? stobj.common.max : new_common.max);
            let nval = (typeof value == 'number' ? value : parseFloat(value));
            if (isNaN(nval)) {
                if (minval !== undefined && typeof minval === 'number')
                    nval = minval;
                else
                    nval = 0;
            }
            if (nval < minval) {
                new_common.color = '#FF0000'
                value = minval
                this.stashErrors(`${stateId}.min`,`State value for ${stateId} has value "${nval}" less than min "${minval}".`, false );
            } else if (nval > maxval) {
                new_common.color = '#FF0000'
                value = maxval;
                this.stashErrors(`${stateId}.max`,`State value for ${stateId} has value "${nval}" greater than max "${maxval}".`, false );
            }
            else new_common.color = new_common.color ? new_common.color : null;
        }

        if (stobj) {
            // always update common if common is provided
            if (stobj.common) {
                for (const property in new_common) {
                    if (stobj.common[property] != undefined) {
                        if (this.deepCompare(stobj.common[property],new_common[property])) {
                            delete new_common[property];
                        }
                    }
                }
            }
        } else {
            const matches = stateId.match((/\./g));
            if (matches && matches.length>1) {
                const channels = stateId.split('.');
                const SubChannels = [channels.shift()];
                channels.pop();
                for (const channel of channels) {
                    SubChannels.push(channel);
                    const id = SubChannels.join('.');
                    if (new_native) {
                        await this.adapter.extendObjectAsync(id, {type: 'channel', common: { name:channel}, native:new_native})
                    }
                    else await this.adapter.extendObjectAsync(id, {type: 'channel', common: { name:channel}})
                }
            }
        }

        if (new_common.color=== null && (stobj?.common?.color === undefined || stobj?.common.color === null)) delete new_common.color;
        // only change object when any common property has changed
        if (devObj) {
            if (utils.compareObjects(new_common, stobj?.common) || utils.compareObjects(new_native, stobj?.native)) {
                this.adapter.extendObject(stateId, {type: 'state', common: new_common, native: new_native}, () =>
                    value !== undefined && this.setState_typed(stateId, value, true, stobj ? stobj.common.type : new_common.type));
            } else if (value !== undefined && stobj) {
                this.setState_typed(stateId, value, true, stobj.common.type);
            }
        }
    }

    setState_typed(id, value, ack, type, callback) {
        // never set a null or undefined value
        if (value === null || value === undefined) return;
        if (!type) {
            if (this.debugActive) this.debug('SetState_typed called without type');
            // identify datatype, recursively call this function with set datatype
            this.adapter.getObject(id, (err, obj) => {
                if (obj && obj.common) {
                    this.setState_typed(id, value, ack, obj.common.type, callback);
                } else {
                    this.setState_typed(id, value, ack, 'noobj', callback);
                }
            });
            return;
        }
        if (typeof value !== type) {
            if (this.debugActive) this.debug(`SetState_typed : converting ${JSON.stringify(value)} for ${id} from ${typeof value} to ${type}`);
            switch (type) {
                case 'number':
                    value = parseFloat(value);
                    if (isNaN(value)) {
                        value = 0;
                    }
                    break;
                case 'string':
                case 'text':
                    value = JSON.stringify(value);
                    break;
                case 'boolean': {
                    if (typeof value == 'number') {
                        value = value !== 0;
                        break;
                    }
                    const sval = JSON.stringify(value).toLowerCase().trim();
                    value = sval === 'true' || sval === 'yes' || sval === 'on';
                }
                    break;
                case 'object' : break;
                default:
                    if (['array','file','json','mixed','multistate','number','object','string'].includes(type)) break;
                    this.stashErrors(`etype:${id}`,`set_state_typed: trying to set a value on a strangely typed object: ${type} for id ${id} : ${JSON.stringify(Error().stack)}`);
                    break;
            }
        }
        this.adapter.setState(id, value, ack, callback);
    }

    async addLegacyDevice(model) {
        return await modelDefinitions.findModel(model, undefined, true);
    }

    async getDefaultGroupIcon(id, members) {
        let groupID = Number(id);
        if (typeof id == 'string' && isNaN(groupID)) {
            const regexResult = id.match(new RegExp(/group_(\d+)/));
            if (!regexResult) return '';
            groupID = Number(regexResult[1]);
        } else if (typeof id == 'number') {
            groupID = id;
        }
        if (groupID <= 0 || groupID > 65535) return 'img/group_x.png';
        if (typeof members != 'number') {
            const group = await this.adapter.zbController.getGroupMembersFromController(groupID)
            if (typeof group == 'object')
                return `img/group_${Math.max(Math.min(group.length, 7), 0)}.png`
            else
                return 'img/group_x.png'
        }
        return `img/group_${Math.max(Math.min(members, 7), 0)}.png`
    }

    async updateDev(dev_id, dev_name, model) {

        const verifiedDeviceName = this.verifyDeviceName(dev_id, model, (dev_name ? dev_name : model));
        if (this.debugActive) this.debug(`UpdateDev called with '${this.deviceLabel(dev_id, model)}', ${dev_name}, ${model}, ${verifiedDeviceName}`);
        const id = '' + dev_id;
        const objId = model=='group' ? typeof dev_id == 'string' && dev_id.includes('group') ? dev_id : `group_${dev_id}` : dev_id;
        const obj = await this.adapter.getObjectAsync(objId);
        this.adapter.zbController.setDeviceDisabled(dev_id, (obj?.common?.deactivated == true));
        const modelDesc = await modelDefinitions.findModel(model, `0x${dev_id}`, this.localConfig.getModelOption(model, 'legacy'));
        const modelIcon = (model == 'group' ?
            await this.getDefaultGroupIcon(dev_id) :
            modelDesc && modelDesc.icon ? modelDesc.icon : 'img/unknown.png');
        let icon = this.localConfig.IconForId(dev_id, model, modelIcon);

        // download icon if it external and not undefined
        if (model === undefined) {
            this.warn(`download icon for undefined Device '${dev_id}' not available. Check your devices.`);
        } else {
            const model_modif = model.replace(/\//g, '-');
            const pathToAdminIcon = `img/${model_modif}.png`;


            if (icon.startsWith('http')) {
                try {
                    this.downloadIconToAdmin(icon, pathToAdminIcon)
                    icon = `img/${model_modif}.png`;
                } catch (e) {
                    this.warn(`ERROR : icon not found at ${icon}`);
                }
            }
        }

        const myCommon = {
            name: verifiedDeviceName,
            type: model,
            icon,
            color: (obj && obj.common && obj.common.deactivated) ? `#888888` : null,
            statusStates: (obj && obj.common && obj.common.deactivated) ? null : {onlineId: `${this.adapter.namespace}.${dev_id}.available`}
        }
        if (obj) {
            await this.adapter.extendObjectAsync(id, {
                type: 'device',
                common: myCommon,
                native: { modelIcon: modelIcon, id:dev_id }
            });
            //this.cacheDeviceName(id, __dev_name);
        } else {
            await this.adapter.setObjectNotExistsAsync(id, {
                type: 'device',
                // actually this is an error, so device.common has no attribute type. It must be in native part
                common: myCommon,
                native: {
                    id: dev_id,
                    modelIcon: modelIcon,
                }
            });
            // setObjectNotExists only writes (and returns an id) when the object did not exist -
            // only mirror the name in that case, an existing object keeps its stored name.
            //if (created) this.cacheDeviceName(id, __dev_name);
        }
    }

    async downloadIconToAdmin(url, target) {
        const namespace = `${this.adapter.name}.admin`;
        this.adapter.fileExists(namespace, target, async (err,result) => {
            if (result) return;
            // only download the image if
            // - it is not found
            // - it is not already downloaded (tracked by target file, as several models can share one url)
            if (this.ImagesToDownload.indexOf(target) ==-1) {
                await this.downloadIcon(url, target);
            }
        });
    }

    async downloadIcon(url, image_path) {
        try {
            const namespace = `${this.adapter.name}.admin`;
            this.ImagesToDownload.push(image_path);
            this.info(`downloading ${url} to ${image_path}`);
            const data = await this.downloadImageWithHttp(url);
            if (data) {
                this.adapter.writeFile(namespace, image_path, data, (err) => {
                    if (err) {
                        this.error(`error writing ${image_path} to admin: ${err.message ? err.message : 'no message given'}`);
                    }
                    else this.info(`downloaded ${url} to ${image_path}.`)
                });
            }
        }
        catch (error) {
            this.error('error in downloadIcon:  ', error && error.message ? error.message : 'no message given');
        }
    }

    async downloadImageWithHttp(url) {
        return new Promise((resolve, reject) => {
            const data = [];
            https.get(url, (res) => {
                res.on('data', (chunk) => { data.push(chunk); });
                res.on('end', () => { resolve(Buffer.concat(data)); });
                res.on('error', reject);
            }).on('error', reject);
        });
    }
    CleanupRequired(set) {
        try {
            if (typeof set === 'boolean') this.cleanupRequired = set;
            return this.cleanupRequired;
        }
        catch (error) {
            if (this.debugActive) this.debug(`Error setting cleanup required: ${error && error.message ? error.message : 'no message available'}`);
        }
    }

    async syncDevStates(dev, model) {
        if (this.debugActive) this.debug('synchronizing device states for ' + "'" + this.deviceLabel(dev.ieeeAddr, model) + "'" + ' (' + model + ')');
        const devId = utils.zbIdorIeeetoAdId(this.adapter, dev.ieeeAddr, false);
        // devId - iobroker device id
        const devStates = await this.getDevStates(dev.ieeeAddr, model);
        if (!devStates) {
            return;
        }
        const states = devStates.states;

        for (const stateInd in states) {
            if (!states.hasOwnProperty(stateInd)) {
                continue;
            }

            const statedesc = states[stateInd];
            if (statedesc === undefined) {
                this.error(`syncDevStates: Illegal state in ${JSON.stringify(dev)} -  ${JSON.stringify(stateInd)}`);
                return;
            }
            // Filter out non routers or devices that are battery driven for the availability flag
            if (statedesc.id === 'available' && dev.type != 'Router' && dev.type != 'EndDevice') {
                /* if (!(dev.type === 'Router') || dev.powerSource === 'Battery') {
                    continue;
                } */
                continue;
            }
            // lazy states
            if (statedesc.lazy) {
                continue;
            }

            const common = {
                name: statedesc.name,
                type: statedesc.type,
                unit: statedesc.unit,
                read: statedesc.read,
                write: statedesc.write,
                icon: statedesc.icon,
                role: statedesc.role,
                min: statedesc.min,
                max: statedesc.max,
                states: statedesc.states,
                color: null,
            };
            const native = {
                category: statedesc.category
            };
            if (statedesc.isAction) native.isAction = true;
            this.updateState(devId, statedesc.id, undefined, common, native);
        }
        this.deleteOrphanedDeviceStates(dev.ieeeAddr, model, false, undefined, true);
    }

    async elevatedMessage(device, message, isError) {
        if (isError) this.error(message); else this.warn(message);
        // emit data here for debug tab later

    }

    async elevatedDebugMessage(id, message, isError) {
        if (isError) this.error(message); else this.warn(message);
        this.emit('debugmessage', {id: id, message:message});
    }

    async getFromDefinedState(devId, stateDesc) {
        const state = await this.adapter.getState(`${devId}.${stateDesc.id}`);
        if (stateDesc.setter) return stateDesc.setter(state.val);
        return state?.val;
    }

    async publishToDefinedState(devId, model, statedesc, payload, debugId) {
        const has_elevated_debug = (this.checkDebugDevice(devId) && !payload.hasOwnProperty('msg_from_zigbee'));
        const rawValue = payload[statedesc.prop] ?? payload[statedesc.id];
        let value = undefined;
        let mode = 'prop/id'
        if (statedesc.getter) {
            value = statedesc.getter(payload);
            mode = 'getter'
        } else {
            value = rawValue;
        }

        let stateID = statedesc.id;

        if (statedesc.compositeGetter) {
            const compositePayload = statedesc.compositeGetter(payload);
            if (compositePayload) await this.publishToState(devId, model, compositePayload, debugId);
        }

        // checking value
        if (value === undefined || value === null) {
            const message = `value '${JSON.stringify(value)}' from device '${this.deviceLabel(devId, model)}' via ${mode} for '${statedesc.name} (ID ${statedesc.id} ${statedesc.prop ? 'with property '+statedesc.prop : ''})`;
            if (has_elevated_debug) this.emit('device_debug', { ID:debugId, data: { states:[{id:stateID, value:value, payload:payload }],flag:'04', IO:true }, message});
            else if (this.debugActive) this.debug(message);
            return {};
        }

        const message = `value generated '${typeof(value) == 'object' ? JSON.stringify(value) : value}' from device '${this.deviceLabel(devId, model)}' for '${statedesc.name}'`;
        if (statedesc.id != 'msg_from_zigbee' && has_elevated_debug ) {
            this.emit('device_debug', { ID:debugId, data: { states:[{id:stateID, value:value, payload:payload }],flag:'04', IO:true }, message});
        }
        else if (this.debugActive) this.debug(message);

        const common = {
            name: statedesc.name,
            type: statedesc.type,
            unit: statedesc.unit,
            read: statedesc.read,
            write: statedesc.write,
            icon: statedesc.icon,
            role: statedesc.role,
            min: statedesc.min,
            max: statedesc.max,
            color: null,
        };

        if (typeof value === 'object' && value.hasOwnProperty('stateid')) {
            stateID = `${stateID}.${value.stateid}`;
            if (value.hasOwnProperty('unit')) {
                common.unit = value.unit;
            }
            common.name = value.name ? value.name : value.stateid;
            common.role = value.role ? `value.${value.role}` : 'number';
            value = value.value;
        }

        // if needs to return value to back after timeout
        if (statedesc.isEvent) {
            this.updateStateWithTimeout(devId, statedesc.id, value, common, 300, (typeof value == typeof (!value) ? !value : ''));
            if (has_elevated_debug) this.emit('device_debug', { ID:debugId, data: { flag:'SUCCESS', IO:true }});

        } else {
            if (statedesc.prepublish) {
                this.collectOptions(devId, model, false, options =>
                    statedesc.prepublish(devId, value, newvalue => {
                        this.updateState(devId, stateID, newvalue, common) }, options)
                );
                if (has_elevated_debug) this.emit('device_debug', { ID:debugId, data: { flag:'SUCCESS', IO:true }});
            } else {
                this.updateState(devId, stateID, value, common);
                if (has_elevated_debug) this.emit('device_debug', { ID:debugId, data: { flag:'SUCCESS', IO:true }});
            }
        }
        const key = (payload[statedesc.prop] ?? '###') === '###' ? statedesc.id : statedesc.prop;
        return key ? {key:key, value:rawValue} : {};

    }

    async publishToState(devId, model, payload, debugId) {
        try {
            const publishedStates = {};
            if (!debugId) debugId = Date.now();
            const devStates = await this.getDevStates(`0x${devId}`, model);

            const has_elevated_debug = (this.checkDebugDevice(devId) && !payload.hasOwnProperty('msg_from_zigbee'));

            const message = `message received '${JSON.stringify(payload)}' from device '${this.deviceLabel(devId, model)}' type '${model}'`;

            if (has_elevated_debug)
                this.emit('device_debug', { ID:debugId, data: { deviceID: devId, flag:'03', IO:true }, message:message});
            else
                if (this.debugActive) this.debug(message);
            if (!devStates) {
                const message = `no device states for device '${devId}' type '${model}'`;
                if (has_elevated_debug)this.emit('device_debug', { ID:debugId, data: { error:'NOSTATE',states:[{ id:'--', value:'--', payload:payload}], IO:true }, message:message});
                else if (this.debugActive) this.debug(message);
                return undefined;
            }
            // find states for payload
            if (devStates.states !== undefined) {
                try {
                    const states = devStates.states.filter(statedesc => payload.hasOwnProperty(statedesc.prop ? statedesc.prop: statedesc.id)
                    );

                    for (const stateInd in states) {
                        const statedesc = states[stateInd];
                        const publishResult = await this.publishToDefinedState(devId, model, statedesc, payload, debugId);
                        if (publishResult?.key)
                            publishedStates[publishResult.key] = publishResult.value;
                    }
                } catch (e) {
                    const message = `unable to enumerate states of '${devId}' for payload ${JSON.stringify(payload)}, ${(e ? e.name : 'undefined')} (${(e ? e.message : '')}).`;
                    if (has_elevated_debug) this.emit('device_debug', { ID:debugId, data:{ error:'ESTATE', IO:true }, message:message});
                    else if (this.debugActive) this.debug(message);
                }
                const message = `No value published for device '${devId}'`;
                if (Object.keys(publishedStates).length == 0) {
                    if (has_elevated_debug) this.emit('device_debug', { ID:debugId, data:{ states:[{id:'no state', value:'no value', inError:true, payload:payload }], flag:'04', IO:true }, message:message});
                    else if (this.debugActive) this.debug(message);
                }
            }
            else {
                const message = `ELEVATED IE05 - NOSTATE: No states matching the payload ${JSON.stringify(payload)} for device '${devId}'`;
                if (has_elevated_debug) this.emit('device_debug', { ID:debugId, data:{ error:'NOSTATE', IO:true }, message});
                else if (this.debugActive) this.debug(message);
            }
            return publishedStates;
        }
        catch (error) {
            this.error('Something went horribly wrong: ' + (error && error.message ? error.message : 'no reason given'));
        }
        return [];
    }

    postProcessConvertedFromZigbeeMessage(definition, payload, options, device) {
    // Apply calibration/precision options
        // exposes can be a function (dynamic exposes) - build the list once per message, not once per key
        let definitionExposes;
        for (const [key, value] of Object.entries(payload)) {
            definitionExposes ??= Array.isArray(definition.exposes) ? definition.exposes : definition.exposes(device, {});
            const expose = definitionExposes.find((e) => e.property === key);

            if (!expose) continue;

            if (expose &&
            expose.name in zigbeeHerdsmanConvertersUtils.calibrateAndPrecisionRoundOptionsDefaultPrecision &&
            value !== '' &&
            typeof value === 'number') {
                try {
                    payload[key] = zigbeeHerdsmanConvertersUtils.calibrateAndPrecisionRoundOptions(value, options, expose.name);
                } catch (error) {
                    this.warn(`Failed to apply calibration to '${expose.name}': ${error && error.message ? error.message: 'no reason given'}`);
                }
            }
        }
    }

    async processConverters(converters, devId, model, mappedModel, message, meta, debugId, has_elevated_debug) {
        let cnt = 0;
        const publish = async (payload, dID) => {
            if (typeof payload === 'object') {// && Object.keys(payload).length > 0) {
                const published = await this.publishToState(devId, model, payload,dID);
                if (metaStates) {
                    if (typeof meta.state != 'object') meta.state = {};
                    for (const state of [...metaStates, ...metaMessages]) {
                        if (published.hasOwnProperty(state)) {
                            meta.state[state] = published[state];
                        }
                    }
                }
            }
            else if (has_elevated_debug)
                this.emit('device_debug', {ID:debugId,data: { error:`EPAYLD`, IO:true }, message:` payload ${JSON.stringify(payload)} is empty`})
        };
        const options = await new Promise((resolve, reject) => {
            this.collectOptions(devId, model, false, (options) => {
                resolve(options);
            });
        });

        const metaStates = utils.getEntryArray(options?.meta_state ?? '');
        const metaMessages = utils.getEntryArray(options?.meta_message ?? '');
        if (metaMessages.length && meta.message == undefined) meta.message = {};

        for (const mm of metaMessages) {
            if (meta.state[mm] != undefined && meta.message[mm] == undefined)
                meta.message[mm] = meta.state[mm];

        }


        if (Object.keys(meta.message ?? {}).length == 0) delete meta.message;

        const chain = [];
        for (const converter of converters) {
            const idx = cnt++;
            chain.push(new Promise((resolve) => {
                if (has_elevated_debug) this.emit('device_debug', {ID:debugId,data: { flag:`02.${cnt}a`, IO:true }, message:`converter ${cnt} : Cluster ${converter.cluster}`})
                try {
                    const payloadConv = converter.convert(mappedModel, message, publish, options, meta);
                    if (has_elevated_debug) {
                        const metapost = meta ? {
                            deviceIEEE: meta.device ? meta.device.ieeeAddr : 'no device',
                            deviceModelId: meta.device ? meta.device.ModelId : 'no device',
                            logger: meta.logger ? (meta.logger.constructor ? meta.logger.constructor.name : 'not a class') : 'undefined',
                            state : meta.state
                        } : 'undefined';
                        this.emit('device_debug', {ID:debugId,data: { flag:`02.${idx}b`, IO:true }, message:` data: ${safeJsonStringify(message.data)} options: ${safeJsonStringify(options)} meta:${safeJsonStringify(metapost)} result:${safeJsonStringify(payloadConv)}`})
                    }
                    if (typeof payloadConv === 'object') {
                        resolve(payloadConv);
                    }
                    else resolve({});
                }
                catch (error) {
                    const msg = `Error while processing converters DEVICE_ID: '${this.deviceLabel(devId, model)}' cluster '${converter.cluster}' type '${converter.type}' ${error && error.message ? ' message: ' + error.message : ''}`;
                    if (has_elevated_debug) this.emit('device_debug', { ID:debugId, data: { error:'EPROC', IO:true }, message: `${msg} - ${error?.stack ?? 'no stack available'}` });
                    this.warn(msg);
                    resolve ({})
                }
            }));
        }
        const candidates = await Promise.all(chain);
        const payload = {};

        for (const candidate of candidates) {
            for (const key in candidate) {
                payload[key] = candidate[key];
            }
        }


        if (Object.keys(payload).length > 0)
        {
            if (Object.keys(options).length > 0)
            {
                const premsg = `candidates: ${JSON.stringify(candidates)} => payload ${JSON.stringify(payload)}`
                this.postProcessConvertedFromZigbeeMessage(mappedModel, payload, options, message.device);
                if (has_elevated_debug) this.emit('device_debug', {ID:debugId,data: { flag:`02.${cnt}d`, IO:true }, message:`${premsg} => processed payload : ${JSON.stringify(payload)}`})
            }
            else if (has_elevated_debug) this.emit('device_debug', {ID:debugId,data: { flag:`02.${cnt}c`, IO:true }, message:`candidates: ${JSON.stringify(candidates)} => payload ${JSON.stringify(payload)}`})
            publish(payload, debugId);
            await utils.updateMeta(this.adapter, devId, meta, [...metaStates, ...metaMessages]);
        }
    }

    async onZigbeeEvent(type, entity, message) {
        if (this.debugActive) this.debug(`onZigbeeEvent: Type ${type} device ${JSON.stringify(utils.entityData(entity, {entity:true, device:true, model: true}))}))} incoming event: ${JSON.stringify(utils.zigbeeMessageData(message))}`);
        if (!entity) {
            return;
        }
        if (entity?.model === 'Coordinator') {
            return;
        }


        const device = entity.device;
        const mappedModel = entity.mapped;
        const model = entity.mapped ? entity.mapped.model : entity.device.modelID;
        const cluster = message.cluster;
        const devId = utils.zbIdorIeeetoAdId(this.adapter, device.ieeeAddr, false);
        //const meta = {device};

        const has_elevated_debug = this.checkDebugDevice(devId);
        const debugId = Date.now();
        if (device.interviewState === 'IN_PROGRESS') {
            this.debug(`zigbee event for '${this.deviceLabel(device.ieeeAddr, model)}' received during interview!`);
            return;
        }

        if (type === 'commandQueryNextImageRequest' && device.type !== 'Coordinator') {
            try {
                await message.endpoint.commandResponse(
                    'genOta',
                    'queryNextImageResponse',
                    { status: Zcl.Status.NO_IMAGE_AVAILABLE },
                    undefined,
                    message.meta.zclTransactionSequenceNumber,
                );
                this.debug(`Answered unsolicited OTA query from '${this.deviceLabel(device.ieeeAddr, model)}' with NO_IMAGE_AVAILABLE`);
            } catch (error) {
                this.error(`Failed to answer unsolicited OTA query from '${this.deviceLabel(device.ieeeAddr, model)}' (${error && error.message ? error.message : error})`);
            }
        }

        // everything from here on needs the model definition and the objects of the device
        if (!this.isDeviceRegistered(entity)) {
            this.debug(`message from '${this.deviceLabel(device.ieeeAddr, model)}' dropped - the device is not registered yet`);
            return;
        }

        // raw message data for logging and msg_from_zigbee
        const msgForState = Object.assign({}, message);
        delete msgForState['device'];
        delete msgForState['endpoint'];
        msgForState['endpoint_id'] = message.endpoint.ID;

        const blockedTypes = ['attributeReport', 'readResponse', 'commandQueryNextImageRequest', 'raw'];

        if (message.device.type != 'Coordinator' && !blockedTypes.includes(type)) {
            const ReadTriggerKey = `${message.endpoint.deviceIeeeAddress}.${message.endpoint.ID}`;
            const src = this.bindingInfo[ReadTriggerKey] ?? {};
            const rcs = [];

            for (const target of Object.values(src?.binds ?? {})) {
                if (target.endpoint > -1 && target.address != this.coordinatorIEEE) {
                    for (const cluster of target.clusters ?? []) {
                        const key = `${target.address}-EP-${target.endpoint}-CL-${cluster}`;
                        switch (cluster) {
                            case 768:
                            case 'lightingColorControl':
                                {
                                    const handle = this.boundReads[key];
                                    if (handle) this.adapter.clearTimeout(handle);
                                    this.boundReads[key] = this.adapter.setTimeout(() => {
                                        try {
                                            this.adapter.emit('sendToZigbee', { message: {id:target.address, ep: target.endpoint, cid:cluster, cmd:'read', cmdType:'foundation',
                                                zclData:{ 'currentHue':{}, 'currentSaturation':{}, 'currentX':{}, 'currentY':{}, 'colorTemperature':{}} }});
                                            delete this.boundReads[key];
                                        } catch (error) {
                                            /* intentionally empty */}
                                    }, 500);
                                }
                                break;
                            case 6:
                            case 'onOff':
                                {
                                    const handle = this.boundReads[key];
                                    if (handle) this.adapter.clearTimeout(handle);
                                    this.boundReads[key] = this.adapter.setTimeout(() => {
                                        try {
                                            this.adapter.emit('sendToZigbee', { message: {id:target.address, ep: target.endpoint, cid:cluster, cmd:'read', cmdType:'foundation', zclData:{ 'onOff':{}} }});
                                            delete this.boundReads[key];
                                        } catch (error) {
                                            /* intentionally empty */}
                                    }, 500);
                                }
                                break;
                            case 8:
                            case 'genLevelCtrl':
                                {
                                    const handle = this.boundReads[key];
                                    if (handle) this.adapter.clearTimeout(handle);
                                    this.boundReads[key] = this.adapter.setTimeout(() => {
                                        try {
                                            this.adapter.emit('sendToZigbee', { message: {id:target.address, ep: target.endpoint, cid:cluster, cmd:'read', cmdType:'foundation', zclData:{ 'currentLevel':{}} }});
                                            //this.warn(`reading ${key}`);
                                            delete this.boundReads[key];
                                        } catch (error) {
                                            /* intentionally empty */}
                                    }, 500);
                                }
                                break;

                        }
                    }
                }

            }
        }
        if (has_elevated_debug) {
            const message = `Zigbee Event of Type ${type} from device '${this.deviceLabel(device.ieeeAddr, model)}', incoming event: ${safeJsonStringify(msgForState)}`;
            this.emit('device_debug', { ID:debugId, data: { ID: device.ieeeAddr, payload:safeJsonStringify(msgForState), flag:'01', IO:true }, message:message});

        }
        const meta = await this.checkIfModelUpdate(entity) ?? {};
        meta.logger = this;
        meta.device = device;

        let _voltage = 0;
        let _temperature = 0;
        let _humidity = 0;

        let isMessure = false;
        let isBattKey = false;

        if (mappedModel && mappedModel.meta && mappedModel.meta.battery) {
            const isVoltage = mappedModel.meta.battery.hasOwnProperty('voltageToPercentage');

            if (isVoltage) {
                const keys = Object.keys(message.data);

                for (const key of keys) {
                    const value = message.data[key];

                    if (value && value[1]) {
                        if (key == 65282 && value[1][1]) {
                            _voltage = value[1][1].elmVal;
                            isBattKey = true;
                            break;
                        }
                        if (key == 65281) {
                            _voltage = value[1];
                            isBattKey = true;
                            _temperature = value[100];
                            _temperature = _temperature /100;
                            _humidity = value[101];
                            _humidity = _humidity / 100;
                            isMessure = true;
                            break;
                        }
                    }
                }
            }
        }

        // always publish link_quality and battery
        if (message.linkquality) { // send battery with
            this.publishToDefinedState(devId, model, this.commonStates.linkquality, {linkquality: message.linkquality}, debugId);
            if (isBattKey) {
                const  battProz = zigbeeHerdsmanConvertersUtils.batteryVoltageToPercentage(_voltage,entity.mapped.meta.battery.voltageToPercentage);
                this.publishToState(devId, model, {voltage: _voltage, battery: battProz}, debugId);
            }
            if (isMessure) {
                this.publishToState(devId, model, {temperature: _temperature, humidity: _humidity}, debugId);
            }
        }

        this.publishToDefinedState(devId, model, this.commonStates.msg_from_zigbee, {msg_from_zigbee: safeJsonStringify(msgForState)}, -1);

        if (!entity.mapped) {
            return;
        }

        let converters = [...(mappedModel?.fromZigbee || []),...(mappedModel?.toZigbee || [])].filter(c => c && c.cluster === cluster && (
            Array.isArray(c.type) ? c.type.includes(type) : c.type === type));


        if (!converters.length && type === 'readResponse') {
            converters = mappedModel.fromZigbee.filter(c => c.cluster === cluster && (
                Array.isArray(c.type) ? c.type.includes('attributeReport') : c.type === 'attributeReport'));
        }

        if (has_elevated_debug) {
            const message = `${converters.length} converter${converters.length > 1 ? 's' : ''} available for '${mappedModel.model}' '${this.deviceLabel(devId, model)}' with cluster '${cluster}' and type '${type}'`;
            this.emit('device_debug', { ID:debugId, data: { flag:'02', IO:true }, message:message})
        }

        if (!converters.length) {
            if (type !== 'readResponse' && type !== 'commandQueryNextImageRequest') {
                const message = `No converter available for '${mappedModel.model}' '${this.deviceLabel(devId, model)}' with cluster '${cluster}' and type '${type}'`;
                if (has_elevated_debug) this.emit('device_debug', { ID:debugId, data: { error:'NOCONV', IO:true }, message:message});
                else if (this.debugActive) this.debug(message);
            }
            return;
        }

        /*if (entity?.options.meta_state) {
            if (typeof entity.options.meta_state === 'string') for (const s of entity.options.meta_state.split(',')) {
                const state = s.trim();
                if (!(meta.state && meta.state.hasOwnProperty(state))) {
                    const modelStates = modelDefinitions.findModel(model, device.ieeeAddr, false)?.states;
                    if (modelStates) {
                        const stateDesc = modelStates.find((s) => s.id == state);
                        if (stateDesc) {
                            const metaState = meta.state ?? {};
                            metaState[state] = await this.getFromDefinedState(devId, stateDesc);
                            meta.state = metaState;
                        }
                    }
                }
            }
        }*/

        // for tuya
        if (!meta?.state?.state) {
            if (typeof meta?.state != 'object' || Array.isArray(meta.state)) meta.state = { state: '' };
            else meta.state.state = '';
        }



        try {
            await this.processConverters(converters, devId, model, mappedModel, message, meta, debugId, has_elevated_debug);
        }
        catch(error) {
            //   'Error: Expected one of: 0, 1, got: 'undefined''
            if (cluster !== '64529') {
                if (has_elevated_debug) this.emit('device_debug', { ID:debugId, data: { error:'EPROC', IO:true }});
                this.error(`Error while processing converters DEVICE_ID: '${this.deviceLabel(devId, model)}' cluster '${cluster}' type '${type}'`);
                this.error(`error message: ${error && error.message ? error.message : ''}`);
            }
        }
    }

    async stop() {
        // Force an immediate synchronous flush on shutdown. retainData() without the flag only
        // (re)arms the 500ms debounce timer, which never fires once onUnload tears the process
        // down - so pending changes (e.g. a device rename via updateDeviceName) would be lost.
        return this.localConfig.retainData(true);
    }
}

module.exports = StatesController;
