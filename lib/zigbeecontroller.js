'use strict';

const pathLib = require('node:path');
const ZigbeeHerdsman = require('zigbee-herdsman');
const zigbeeHerdsmanConverters = require('zigbee-herdsman-converters');
const ZDO = require('zigbee-herdsman/dist/zspec/zdo');
const zigbeeHerdsmanConvertersPhilips = require('zigbee-herdsman-converters/lib/philips');
const EventEmitter = require('events').EventEmitter;
const safeJsonStringify = require('./json');
const DeviceAvailabilityExt = require('./zbDeviceAvailability');
const DeviceConfigureExt = require('./zbDeviceConfigure');
const DeviceEventExt = require('./zbDeviceEvent');
const DelayedActionExt = require('./zbDelayedAction');
const utils = require('./utils');
const { devLabel } = require('./deviceLabel');
const { LibraryLogBridge } = require('./libraryLog');

const { access, constants } =require('node:fs/promises');

const groupConverters = [
    zigbeeHerdsmanConverters.toZigbee.light_onoff_brightness,
    zigbeeHerdsmanConverters.toZigbee.light_color_colortemp,
    zigbeeHerdsmanConvertersPhilips.tz.effect, // Support Hue effects for groups
    zigbeeHerdsmanConverters.toZigbee.ignore_transition,
    zigbeeHerdsmanConverters.toZigbee.cover_position_tilt,
    zigbeeHerdsmanConverters.toZigbee.thermostat_occupied_heating_setpoint,
    zigbeeHerdsmanConverters.toZigbee.tint_scene,
    zigbeeHerdsmanConverters.toZigbee.light_brightness_move,
    zigbeeHerdsmanConverters.toZigbee.light_brightness_step,
    zigbeeHerdsmanConverters.toZigbee.light_colortemp_step,
    zigbeeHerdsmanConverters.toZigbee.light_colortemp_move,
    zigbeeHerdsmanConverters.toZigbee.light_hue_saturation_move,
    zigbeeHerdsmanConverters.toZigbee.light_hue_saturation_step


    /*   zigbeeHerdsmanConverters.toZigbeeConverters.light_onoff_brightness,
    zigbeeHerdsmanConverters.toZigbeeConverters.light_colortemp,
    zigbeeHerdsmanConverters.toZigbeeConverters.light_color,
    zigbeeHerdsmanConverters.toZigbeeConverters.light_alert,
    zigbeeHerdsmanConverters.toZigbeeConverters.ignore_transition,
    zigbeeHerdsmanConverters.toZigbeeConverters.light_brightness_move,
    zigbeeHerdsmanConverters.toZigbeeConverters.light_brightness_step,
    zigbeeHerdsmanConverters.toZigbeeConverters.light_colortemp_move,
    zigbeeHerdsmanConverters.toZigbeeConverters.light_colortemp_step,
    zigbeeHerdsmanConverters.toZigbeeConverters.light_colortemp_startup*/

];

function isFunction(functionToCheck) {
    return functionToCheck && {}.toString.call(functionToCheck) === '[object Function]';
}

class ZigbeeController extends EventEmitter {
    /*
      events:

      log - log (level, msg, data)
      event - preparsed device events (type, dev, msg, data)
      new - new device connected to network (id, msg)
      leave - device leave the network (id, msg)
      join - join countdown (counter)
      ready - connection successfull ()
    */
    constructor(adapter) {
        super();
        this.adapter = adapter;
        this._permitJoinTime = 0;
        this._closingNetwork = false;
        this.transmitPower = 0;
        this.herdsmanStarted = false;
        this.extensions = [
            new DeviceAvailabilityExt(this, {}, adapter.config),
            new DeviceConfigureExt(this, {}),
            new DeviceEventExt(this, {}),
            new DelayedActionExt(this, {}),
        ];
        this.herdsmanTimeoutRegexp = new RegExp(/(\d+)ms/);
        this.herdsmanLogSettings = {};
        this.debugActive = true;
        this.ListDevicesAtStart = adapter.config.listDevicesAtStart;
        this.deviceQueryActive = [];
        this.storedOptions = undefined;
        this.disabledDevices = new Set();
        this.restoringGroups = new Set();
        this.groupOperations = new WeakMap();
        this.groupRestoration = Promise.resolve();
        this.deviceGroups = undefined;
        this.localConfig = adapter.localConfig;
        this.zbcontrollerStarted = 0;
        // devices seen since the start (database, joins, interviews, leaves): ieee -> { paired, model, lastSeen, rejected }
        this.seenDevices = new Map();
        // the log output of zigbee-herdsman and zigbee-herdsman-converters goes into the adapter log
        this.libraryLog = new LibraryLogBridge(adapter);
        this.libraryLog.setup();
        this.libraryLog.attach(ZigbeeHerdsman, zigbeeHerdsmanConverters);
        this.block_query_error_codes = [205,247,248,249,250, 512];
    }

    /**
     * zigbee-herdsman asks this before it interviews a joining device (rejoins included): false makes it send
     * the device away with a leave request - no interview, no database entry, no object.
     */
    async acceptJoiningDevice(ieeeAddr) {
        const ieee = String(ieeeAddr).toLowerCase();
        const seen = this.noteSeen(ieee, { paired: false });
        if (this.localConfig && this.localConfig.isBlocked(ieee)) {
            seen.rejected++;
            this.info(`Join of '${ieee}' rejected: the device is on the join blocklist`);
            return false;
        }
        return true;
    }

    /** Remember a device that was seen, as a source for the blocklist editor in the admin. */
    noteSeen(ieeeAddr, data) {
        const ieee = String(ieeeAddr).toLowerCase();
        const seen = this.seenDevices.get(ieee) || { paired: false, model: undefined, rejected: 0 };
        Object.assign(seen, data, { lastSeen: Date.now() });
        this.seenDevices.set(ieee, seen);
        return seen;
    }

    /** The seen devices: unpaired first, newest first. */
    getSeenDevices() {
        return [...this.seenDevices.entries()]
            .map(([ieee, seen]) => ({ ieee, ...seen }))
            .sort((a, b) => (a.paired === b.paired ? b.lastSeen - a.lastSeen : (a.paired ? 1 : -1)));
    }

    /** After the start: the devices of the database are 'seen', and the blocklist is reported. */
    noteSeenFromDatabase() {
        for (const device of this.getClientIterator(false)) {
            this.noteSeen(device.ieeeAddr, { paired: device.interviewState === 'SUCCESSFUL', model: device.modelID });
        }
        const blocklist = this.localConfig ? this.localConfig.getBlocklist() : [];
        if (blocklist.length === 0) return;
        this.info(`Join blocklist active for ${blocklist.join(', ')}`);
        for (const ieee of blocklist) {
            if (this.seenDevices.has(ieee)) {
                this.warn(`Device '${ieee}' is on the join blocklist but still in the database - the blocklist only refuses a new join, delete the device to get rid of it`);
            }
        }
    }

    setDeviceDisabled(id, status) {
        try {
            const ieee = `0x${id.split('.').pop()}`;
            if (status) this.disabledDevices.add(ieee);
            else this.disabledDevices.delete(ieee);
            return this.disabledDevices.has(ieee);
        }
        catch (error) {
            this.warn(`caught error in setDeviceDisabled with ${id} ${status} : ${error?.message ?? 'no message'}`)
            return false;
        }
    }



    reverseIEEE(source) {
        const rv = [];
        for (let i=0;i<source.length;i+=2)
            rv.push(source.slice(i,i+2))
        return rv.reverse().join('');
    }

    async testConnectable(port) {
        const netAddress = utils.getNetAddress(port);
        if (netAddress && netAddress.strAddress) return netAddress.strAddress;
        try {
            const _port = port.trim();
            await access(_port, constants.R_OK | constants.W_OK);
            return _port;
        }
        catch (error) {
            this.error(`unable to access ${port}`)
            return '';
        }
    }

    async configure(options) {
        this.storedOptions = options;
        if (options.transmitPower != undefined) {
            this.transmitPower = options.transmitPower;
        }

        this.powerText = '';
        if (this.transmitPower !== '0') {
            const powerLevels = {
                '-22': 'low',
                '19': 'high',
                '20': 'high+'
            };

            this.powerText = powerLevels[this.transmitPower] || 'normal';
        }
        this.readAtAnnounce = this.adapter.config.readAtAnnounce;
        this.warnOnDeviceAnnouncement = this.adapter.config.warnOnDeviceAnnouncement;

        //this.info(`  --> transmitPower : ${this.powerText}`);

        const herdsmanSettings = {
            network: {
                panID: options.net.panId,
                extendedPanID: options.net.extPanId,
                channelList: options.net.channelList,
                networkKey: options.net.precfgkey,
            },
            databasePath: pathLib.join(options.dbDir, options.dbPath),
            backupPath: pathLib.join(options.dbDir, options.backupPath),
            transport: {
                path:(typeof options.sp.port == 'string' ? options.sp.port.trim() : options.sp.port),
                adapter: options.sp.adapter,
                baudRate: options.sp.baudRate,
                rtscts: options.sp.rtscts,
            },
            transmitpower: this.transmitPower,
            adapter: {
                forceStartWithInconsistentAdapterConfiguration: options.startWithInconsistent
            },
            legacy : false,

        };
        // detect net port and rebuild
        const tcpPort = utils.getNetAddress(herdsmanSettings.transport.path);
        if (tcpPort && tcpPort.host) {
            herdsmanSettings.transport.path = `tcp://${tcpPort.host}:${tcpPort.port ? tcpPort.port : 80}`;
        }
        // https://github.com/ioBroker/ioBroker.zigbee/issues/668
        if (!options.extPanIdFix) {
            delete herdsmanSettings.network.extendedPanID;
            herdsmanSettings.network.extendedPanID = options.net.extPanId;
        }

        if (options.transmitPower != undefined) {
            herdsmanSettings.transmitPower = options.transmitPower;
        }
        this.disableLed = options.disableLed;
        // join blocklist (localConfig): read live, so a change in the admin needs no restart
        herdsmanSettings.acceptJoiningDeviceHandler = async ieeeAddr => this.acceptJoiningDevice(ieeeAddr);
        this.herdsmanSettings = herdsmanSettings;
        this.herdsmanLogSettings.panID = herdsmanSettings.network.panID;
        this.herdsmanLogSettings.channel = herdsmanSettings.network.channelList[0];
        this.herdsmanLogSettings.extendedPanID = utils.byteArrayToString(herdsmanSettings.network.extendedPanID);
        this.callExtensionMethod('setOptions', [{
            pingCluster: this.adapter.config.pingCluster,
            startReadDelay: this.adapter.config.readAllAtStart ? this.adapter.config.startReadDelay : 0,
            disableForcedPing: false,
            pingTimeout: 300,
            pingCount: 3
        }]);
    }

    async stopHerdsman(destroy) {
        try {
            this.emit('pairing', 'stopping zigbee-herdsman');
            await this.herdsman.stop();
        }
        catch (error) {
            this.emit('pairing', `error stopping zigbee-herdsman: ${error && error.message ? error.message : 'no reason given'}`);
        }
        this.isConfigured = false;
        this.emit('pairing', 'herdsman stopped !');
        this.herdsmanStarted = false;
        if (destroy) {
            delete this.herdsman;
        }

    }

    // Start controller
    async start(manual) {
        this.deviceGroups = undefined;
        this.libraryLog.setup(); // forwarding on again after a stop() of the reconnect path
        let closing, attempt;
        try {
            if (!this.herdsman) {
                this.configure(this.storedOptions);
                this.herdsman = new ZigbeeHerdsman.Controller(this.herdsmanSettings, this.adapter.log);
                this.zbcontrollerStarted = 0;
            }
            attempt = ++this.zbcontrollerStarted;
            this.startedManually = manual;
            if (this.zbcontrollerStarted > 1) this.warn(`zbcontroller start started ${this.zbcontrollerStarted} times`);
            this.emit('pairing',`Starting zigbee-herdsman...`);
            this.powerText = '';
            if (this.transmitPower !== '0') {
                const powerLevels = {
                    '-22': 'low',
                    '19': 'high',
                    '20': 'high+'
                };
                this.powerText = powerLevels[this.transmitPower] || 'normal';
            }
            this.info(`configured transmit power : ${this.powerText}`);
            if (this.debugActive) this.debug(`Starting zigbee-herdsman...`);

            if (this.zbcontrollerStarted == 1) {
                // install event handlers before start
                this.herdsman.on('adapterDisconnected', this.handleDisconnected.bind(this));
                this.herdsman.on('deviceAnnounce', this.handleDeviceAnnounce.bind(this));
                this.herdsman.on('deviceInterview', this.handleDeviceInterview.bind(this));
                this.herdsman.on('deviceJoined', this.handleDeviceJoined.bind(this));
                this.herdsman.on('deviceLeave', this.handleDeviceLeave.bind(this));
                this.herdsman.on('message', this.handleMessage.bind(this));
                this.herdsman.on('permitJoinChanged', this.handlePermitJoinChanged.bind(this));
            }

            this.spliceDeviceJoinedEvent(true);
            this.info('Starting Zigbee-Herdsman');
            // after a lost connection herdsman still runs these timers, the start adds new ones
            clearInterval(this.herdsman.backupTimer);
            clearInterval(this.herdsman.databaseSaveTimer);
            const result = await this.herdsman.start();
            this.herdsmanStarted = !this.herdsman.isAdapterDisconnected();
            const cv = await this.herdsman.getCoordinatorVersion();
            const MetaSt = `${cv.meta.transportrev ? cv.meta.transportrev : 'X'}-${cv.meta.product ? cv.meta.product : 'X'}.${cv.meta.majorrel ? cv.meta.majorrel : 'X'}.${cv.meta.minorrel ? cv.meta.minorrel : 'X'}.${cv.meta.maintrel ? cv.meta.maintrel : 'X'}`;
            const msg = `Zigbee-Herdsman started successfully with Coordinator firmware version: ${cv.type} : ${cv.meta.revision ? cv.meta.revision : ''} (${MetaSt})`;
            this.emit('pairing',msg)
            this.info(msg);

            // debug info from herdsman getNetworkParameters
            const debNetworkParam = JSON.parse(JSON.stringify(await this.herdsman.getNetworkParameters()));
            const extendedPanIDDebug = typeof debNetworkParam.extendedPanID === 'string' ? debNetworkParam.extendedPanID.replace('0x', '') : debNetworkParam.extendedPanID;

            this.emit('pairing',`Network parameters: panID=${debNetworkParam.panID} channel=${debNetworkParam.channel} extendedPanID=${this.reverseIEEE(extendedPanIDDebug)}`);
            if (this.debugActive) this.debug(`Network parameters: panID=${debNetworkParam.panID} channel=${debNetworkParam.channel} extendedPanID=${this.reverseIEEE(extendedPanIDDebug)}`);
            // the close takes the coordinator a moment (two broadcasts); the devices below are registered
            // in the meantime, so a device that reports right now does not hit 'Model ... not found'
            closing = this.closeNetwork().then(() => true, error => {
                this.warn(`Unable to close the network after start: ${error.message}`);
                return false;
            });
        } catch (e) {
            // a newer attempt owns the port and the reconnect now - but a manual one does not retry if it fails
            if (attempt && attempt !== this.zbcontrollerStarted) {
                if (this.startedManually && !this.herdsmanStarted) throw e;
                return false;
            }
            const failedAdapter = this.herdsman?.adapter;
            try {
                this.spliceDeviceJoinedEvent(false);
                const debNetworkParam = JSON.parse(JSON.stringify(await this.herdsman.getNetworkParameters()));
                const extendedPanIDDebug = typeof debNetworkParam.extendedPanID === 'string' ? debNetworkParam.extendedPanID.replace('0x', '') : debNetworkParam.extendedPanID;

                const configParameters = `Network parameters in Config     : panID=${this.herdsmanLogSettings.panID} channel=${this.herdsmanLogSettings.channel} extendedPanID=${this.reverseIEEE(this.herdsmanLogSettings.extendedPanID)}`;
                const networkParameters = `Network parameters on Coordinator: panID=${debNetworkParam.panID} channel=${debNetworkParam.channel} extendedPanID=${this.reverseIEEE(extendedPanIDDebug)}`;
                this.emit('pairing',configParameters)
                this.emit('pairing',networkParameters);
                this.info(configParameters)
                this.info(networkParameters);
            }
            catch (error) {
                this.emit('pairing',`Unable to obtain herdsman settings`);
                this.info(`Unable to obtain herdsman settings`)
            }
            try {
                await this.herdsman.stop();
            }
            catch (error) {
                this.emit('pairing','unable to stop zigbee-herdsman after failed startup');
                this.warn('unable to stop zigbee-herdsman after failed startup');
            }
            // herdsman does not close the port if the start failed, and an open port blocks the next attempt
            await failedAdapter?.stop().catch(() => {});
            this.sendError(e);
            const msg = `Starting zigbee-herdsman problem : ${(e && e.message ? e.message : 'no error message')}`
            this.error(msg);
            this.emit('pairing', msg);
            throw 'Error herdsman start';
        }
        // Check if we have to turn off the LED
        try {
            if (this.disableLed) {
                this.debug('Disable LED');
                await this.herdsman.setLED(false);
            } else {
                await this.herdsman.setLED(true);
            }
        } catch (e) {
            this.debug('Unable to disable LED, unsupported function.');
            this.emit('pairing','Unable to disable LED, unsupported function.');
        }

        const deviceIterator = this.getClientIterator();
        let deviceCount = 0;
        try {
            //this.emit('pairing','identifying connected devices')
            for (const device of deviceIterator) {
                deviceCount++;
                // get the model description for the known devices
                const entity = await this.resolveEntity(device);
                if (!entity) {
                    this.debug('failed to resolve Entity for ' + "'" + this.deviceLabel(device.ieeeAddr) + "'");
                    continue;
                }

                this.adapter.getObject(utils.zbIdorIeeetoAdId(this.adapter, device.ieeeAddr, false), (err, obj) => {
                    if (obj && obj.common && obj.common.deactivated) {
                        this.callExtensionMethod('deregisterDevicePing', [device, entity]);
                    } else {
                        this.callExtensionMethod('registerDevicePing', [device, entity]);
                    }
                });
                // ensure that objects for all found clients are present

                if (entity.mapped) {
                    this.emit('new', entity);
                }
                const msg = ("'" + this.deviceLabel(entity.device.ieeeAddr, entity.mapped?.model) + "'" +
                    ` (addr ${entity.device.networkAddress}): ` +
                    (entity.mapped ? `${entity.mapped.model} - ${entity.mapped.vendor} ${entity.mapped.description} ` : `Unsupported (model ${entity.device.modelID})`) +
                    `(${entity.device.type})`);
                if (this.ListDevicesAtStart) this.info(msg);
            }

            const Groups = await this.getGroups();
            for (const group of Groups) {
                if (this.ListDevicesAtStart) this.info(`${group.stateName} (addr ${group.id}): Group with ${group.size} members.`);
            }

            // Log zigbee clients on startup
            const gm = Groups.length > 0 ? `and ${Groups.length} group${Groups.length > 1?'s':''} ` : '';
            const m = deviceCount > 0 ? `${deviceCount} devices ${gm}are part of the network` : `No devices ${gm}`;
            this.info(m);
            this.emit('pairing',m)
            this.noteSeenFromDatabase();
            this.callExtensionMethod('onZigbeeStarted', []);
        }
        catch (error) {
            const msg = 'error iterating devices : '+ (error && error.message ? error.message: 'no reason given');
            this.error(msg);
            this.emit('pairing',msg);
        }
        try {
            this.getGroups();
        }
        catch (error) {
            const msg = 'error iterating groups : '+ (error && error.message ? error.message: 'no reason given');
            this.error(msg);
            this.emit('pairing',msg);
        }
        if (await closing) this.info('Network closed for new devices until pairing is opened');
        // connection lost while starting: the reconnect is already scheduled, 'ready' would cancel it
        if (!this.herdsmanStarted) return;
        this.emit('ready');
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

    event(type, dev, message, data) {
        this.emit('event', type, dev, message, data);
    }

    zhError(error, message) {
        const e = utils.filterZHError(error);
        if ((e.code ?? 0) > 0) {
            this.warn(`${message} with code ${e.code} : ${e.status}`);
        }
        else this.error(`${message} : ${error.message ?? 'no message given'}`);
    }

    sendError(error, message) {
        this.adapter.sendError(error, message);
    }

    callExtensionMethod(method, parameters) {
        const result = [];
        for (const extension of this.extensions) {
            if (extension[method]) {
                try {
                    if (parameters !== undefined) {
                        result.push(extension[method](...parameters));
                    } else {
                        result.push(extension[method]());
                    }
                } catch (error) {
                    this.sendError(error); // currently does nothing, as sentry is disabled
                    this.error(`Failed to call '${extension.constructor.name}' '${method}' (${error.stack})`);
                }
            }
        }
        return Promise.all(result);
    }

    getClientIterator(all) {
        if (this.herdsman.database) {
            return this.herdsman.getDevicesIterator( function(device) { return (all? true: device.type !== 'Coordinator')});
        } else {
            return [].values();
        }
    }

    getGroupIterator() {
        if (this.herdsman.database) {
            return this.herdsman.getGroupsIterator()
        }
        else {
            return[].values();
        }
    }

    async getCoordinatorIeee() {
        if (!this.herdsmanStarted) return  '0x0000000000000001';
        const coordinatorCandidates = await this.herdsman?.getDevicesByType('Coordinator') ?? [];
        if (coordinatorCandidates.length == 0) return '0x0000000000000001';
        else return coordinatorCandidates[0]?.ieeeAddr ?? '0xffffffffffffffff';
    }

    async getBindings() {
        const iterator = this.herdsman.getDevicesIterator();
        const rv = {  }
        const resolvedEntities = {};
        for (const device of iterator) {
            for (const ep of device.endpoints) {
                const ep_binds = ep.binds;
                if (ep_binds && ep_binds.length) {
                    const entity = resolvedEntities[device.ieeeAddr] ?? await this.resolveEntity(device) ?? { };
                    resolvedEntities[device.ieeeAddr] = entity;
                    const bindObj = {
                        address: device.ieeeAddr,
                        endpoint: ep.ID,
                        binds: {
                        },
                        name: this.deviceLabel(device.ieeeAddr, entity?.mapped?.model ?? device.modelID)
                    }
                    rv[`${device.ieeeAddr}.${ep.ID}`] = bindObj;
                    for (const bind of ep_binds) {
                        const ckey = bind.target.groupID ? `${bind.target.groupID}` : `${bind.target.deviceIeeeAddress}.${bind.target.ID}`;
                        if (!bindObj.binds.hasOwnProperty(ckey)) {
                            const entity = resolvedEntities[device.ieeeAddr] ?? this.resolveEntity(device.ieeeAddr) ?? { };
                            resolvedEntities[bind.target.deviceIeeeAddress] = entity;
                            bindObj.binds[ckey] = {
                                address: bind.target.groupID || bind.target.deviceIeeeAddress,
                                type: bind.target.groupID ? 'group' : 'endpoint',
                                endpoint: bind.target.ID || -1,
                                clusters : [bind.cluster.ID],
                                name: this.deviceLabel(device.ieeeAddr, entity?.mapped?.model ?? entity?.device?.modelID)
                            }
                        }
                        else bindObj.binds[ckey].clusters.push(bind.cluster.ID);

                    }
                }
            }
        }
        return rv;
    }

    async zbDeviceCommand(command, devId, statedesc) {
        let actionResult = {error: 'zbDeviceCommand: illegal command ' + command};
        try {
            switch (command) {
                case 'configure':
                case 'reconfigure':
                    actionResult = await this.reconfigure(devId);
                    break;
                case 'interview':
                    actionResult = await this.interview(devId);
                    break;
                case 'startota':
                case 'checkota':
                case 'start_ota':
                case 'check_ota':
                case 'ota':
                    actionResult = { ignored:true };
                    this.adapter.callPluginMethod('otafromState', [devId, statedesc, command]);
                    break;
            }
            if (actionResult?.error) {
                this.error(actionResult.error);
            }
            else {
                if (!(actionResult?.ignored)) {
                    if (statedesc) {
                        this.emit('acknowledge_state', devId, '', statedesc, command);
                    }
                }
                return true;

            }
        } catch (error) {
            this.error(`the command ${command} failed for '${this.deviceLabel(devId)}': ${error?.message}`);
        }
        return false;
    }


    async reconfigure(devId) {
        if (!this.herdsmanStarted) return  {error: 'No active connection to Zigbee Hardware!'};
        this.debug(`Reconfigure '${this.deviceLabel(devId)}'`);
        const entity = await this.resolveEntity(devId);
        if (entity) {
            try {
                const result = await this.callExtensionMethod(
                    'doConfigure',
                    [entity.device, entity.mapped],
                );
                const msg = result.join(',');
                if (msg.length > 5) return {error: msg}
                else return {};
            } catch (error) {
                return {error: `Reconfigure failed ${entity.device.ieeeAddr} ${entity.device.modelID}, (${error.message})`};
            }
        } else {
            return {error: 'No device'};
        }
    }

    async interview(devId)
    {
        const entity = await this.resolveEntity(devId);
        if (entity) try {
            this.info(`manual Interview for '${this.deviceLabel(entity.device.ieeeAddr, entity.mapped?.model)}'`);
            await entity.device.interview(true);
            this.info(`interview for '${this.deviceLabel(entity.device.ieeeAddr, entity.mapped?.model)}' complete`);
        } catch (error) {
            return {error:`Interview failed ${entity.device.ieeeAddr} ${entity.device.modelID}, (${error.message})`}
        }
        return {}

    }

    async getReportings() {
        const iterator = this.herdsman.getDevicesIterator();
        const rv = {  }
        for (const device of iterator) {
            for (const ep of device.endpoints) {
                const ep_binds = ep.configuredReportings;
                if (ep_binds && ep_binds.length) {
                    rv[`${device.ieeeAddr}.${ep.ID}`] = {
                        device: device.ieeeAddr,
                        endpoint: ep.ID,
                        reporting:ep_binds
                    }
                }
            }
        }
        return rv;
    }

    async getGroups() {
        try {
            if (this.herdsman) {
                const rv = [];
                const groupIterator =  this.herdsman.getGroupsIterator();
                for (const g of groupIterator) {
                    const members = await this.getGroupMembersFromController(g.groupID);
                    rv.push({ id: g.groupID, size: (members ? members.length : 0), stateName: 'group_'+g.groupID});
                }
                return rv;
            } else {
                return null;
            }
        } catch (error) {
            this.sendError(error); // currently does nothing, as sentry is disabled
            this.zhError(error, `getGroups: error getting groups or group members`);
            return undefined;
        }
    }

    async removeGroupById(id) {
        const group = await this.getGroupByID(Number(id));
        const members = group ? [...group.members] : [];
        try {
            if (group) {
                for (const endpoint of members) {
                    await this.withEndpointGroups(endpoint, () => endpoint.removeFromGroup(group));
                }
                group.removeFromDatabase();
            }
        } catch (error) {
            this.sendError(error); // currently does nothing, as sentry is disabled
            this.zhError(error, `error in removeGroupById`);
        } finally {
            if (this.deviceGroups && group && this.herdsman.getGroupByID(group.groupID) !== group) {
                for (const endpoint of members) {
                    const endpoints = this.deviceGroups.get(endpoint.getDevice()?.ieeeAddr);
                    const groups = endpoints?.get(endpoint.ID);
                    if (!groups) continue;
                    const retained = groups.filter(candidate => candidate !== group);
                    if (retained.length) endpoints.set(endpoint.ID, retained);
                    else endpoints.delete(endpoint.ID);
                }
            }
        }
    }

    async getGroupByID(id) {
        try {
            const rv = this.herdsman.getGroupByID(id);
            return rv;
        } catch (error) {
            this.sendError(error);  // currently does nothing, as sentry is disabled
            this.zhError(error, `Error in getGroupByID` )
            return undefined;
        }
    }

    async verifyGroupExists(id) {
        try {
            const nid = typeof id === 'number' ? id : parseInt(id);
            let group = await this.herdsman.getGroupByID(nid);
            if (!group) {
                group = await this.herdsman.createGroup(nid);
                group.toZigbee = groupConverters;
                group.model = 'group';
                if (this.debugActive) this.debug(`verifyGroupExists: created group ${nid}`);
            } else {
                if (this.debugActive) this.debug(`verifyGroupExists: group ${nid} exists`);
            }
            return group
        }
        catch (error) {
            this.error(`verifyGroupExists: ${error && error.message ? error.message : 'unspecified error'}`);
        }
    }

    async rebuildGroupIcon(grp) {
        const g = (typeof grp === 'number') ? this.herdsman.getGroupByID(grp) : grp;
        if (typeof g === 'object' && g.groupID)
        {
            const members = await this.getGroupMembersFromController(g.groupID);
            return `img/group_${members.length}.png`
        }
        return 'img/group_x.png';
    }

    async addPairingCode(code) {
        if (this.debugActive) this.debug(`calling addPairingCode with ${code}`);
        if (code) {
            try {
                await this.herdsman.addInstallCode(code);
                this.info(`added code ${code} for pairing`);
                return true;
            }
            catch (error) {
                this.error(`addPairingCode: ${error && error.message ? error.message : 'unspecified error'}`);
            }
        }
        return false;
    }

    async getBindingsFromHerdsman() {

    }

    async getGroupMembersFromController(id) {
        const members = [];
        const debugMessage = [];
        try {
            const group = await this.getGroupByID(Number(id));
            if (group) {
                const groupMembers = group.members;
                for (const member of groupMembers) {
                    const epid = member.ID ? member.ID : -1;
                    const nwk = member.deviceNetworkAddress;
                    const device = this.getDeviceByNetworkAddress(nwk);
                    if (device && device.ieeeAddr) {
                        members.push({
                            ieee: device.ieeeAddr,
                            model: device.modelID,
                            epid,
                            deviceNetworkAddress: nwk,
                            ep: member
                        });
                        debugMessage.push(utils.endpointData(member, {}));
                    }
                }
            } else {
                return undefined;
            }
        } catch (error) {
            this.sendError(error); // currently does nothing, as sentry is disabled
            this.zhError(error, `error in getGroupMembersFromController`);
        }
        this.debug(`GroupMembersFromController for ${id} is ${JSON.stringify(debugMessage)}`);
        return members;
    }

    async getDevice(key) {
        try {
            const dev = await this.herdsman.getDeviceByIeeeAddr(key);
            return dev;
        }
        catch (error) {
            this.error(`getDeviceByIeeeAddr: ${(error && error.message ? error.message : 'no error message')}`);
            return undefined;
        }
    }

    getDevicesByType(type) {
        try {
            return this.herdsman.getDevicesByType(type);
        }
        catch (error) {
            this.error(`getDevicesByType: ${(error && error.message ? error.message : 'no error message')}`);
            return undefined;
        }
    }

    getDeviceByNetworkAddress(networkAddress) {
        try {
            return this.herdsman.getDeviceByNetworkAddress(networkAddress);
        }
        catch (error) {
            this.error(`getDeviceByNetworkAddress: ${(error && error.message ? error.message : 'no error message')}`);
            return undefined;
        }
    }

    async analyzeKey(key) {
        const rv = {
            kind: 'device',
            key: key,
            message: 'success'
        }
        if (typeof key === 'object') {
            return rv;
        }
        if (typeof key === 'number') {
            rv.kind = 'group';
            return rv;
        }
        if (typeof key === 'string') {
            if (key === 'coordinator') {
                rv.kind = 'coordinator'
                return rv;
            };
            const kp = key.split('_');
            if (kp[0] === 'group' && kp.length > 1) {
                rv.kind = 'group';
                rv.key = Number(kp[1]);
                return rv;
            }
            if (key.startsWith('0x')) {
                rv.kind = 'ieee'
                return rv;
            };
            if (key.trim().length === 16) {
                rv.key = `0x${key.trim()}`
                rv.kind = 'ieee';
                return rv;
            };
        }
        rv.message = 'failed';
        return rv;
    }

    async getGroup(id) {
        return await this.herdsman.getGroupByID(id);
    }

    selectName(model, device, modelZigbee) {
        if (modelZigbee && modelZigbee[0] != device && this.adapter.config.newDeviceNames) return modelZigbee[0];
        if (typeof model == 'string' && !model.startsWith('_') && model.length > 2) return model;
        return device ?? 'unknown';
    }

    enpdointFromEpName(entity, ep) {
        if (!entity?.device || !entity?.mapped) return undefined;
        const mapped = entity.mapped;
        const device = entity.device;
        const endpoints = mapped && mapped.endpoint ? mapped.endpoint(device) : null;
        let endpoint;
        if (endpoints && ep != undefined && endpoints[ep]) {
            endpoint = device.getEndpoint(endpoints[ep]);
        } else if (endpoints && endpoints['default']) {
            endpoint = device.getEndpoint(endpoints['default']);
        } else {
            const epNum = parseInt(ep);
            if (!isNaN(epNum)) {
                endpoint = device.getEndpoint(epNum);
            } else {
                endpoint = device.endpoints[0];
            }
        }
        return endpoint;
    }

    async resolveEntity(key, ep) {
        try {
            const _key = await this.analyzeKey(key);
            if (_key.message !== 'success') return undefined;

            if (_key.kind == 'coordinator') {
                const coordinator = this.herdsman.getDevicesByType('Coordinator')[0];
                if (coordinator) return {
                    type: 'device',
                    device: coordinator,
                    endpoint: coordinator.getEndpoint(1),
                    name: 'Coordinator',
                    mapped: { model: 'Coordinator'},
                    options:{}
                };
            }
            if (_key.kind === 'group') {
                let group = await this.herdsman.getGroupByID(_key.key);
                if (!group) group = await this.herdsman.createGroup(_key.key);
                group.toZigbee = groupConverters;
                group.model = 'group';
                return {
                    type: 'group',
                    mapped: group,
                    device: group,
                    endpoint: group,
                    //group,
                    name: `Group ${_key.key}`,
                    id: `group_${_key.key}`,
                    options: {},
                };

            }
            //if (_key.kind === 'ieee')
            const device = (_key.kind === 'ieee' ? this.herdsman.getDeviceByIeeeAddr(_key.key) : key);
            if (device && device.model === 'group') {
                return {
                    type: 'group',
                    mapped: device,
                    device,
                    endpoint: device,
                    name: `Group ${device.groupID}`,
                    id: device.groupID,
                    options:{}
                }
            }
            if (device) {
                const t = Date.now();
                let mapped = undefined;
                try {
                    mapped = await zigbeeHerdsmanConverters.findByDevice(device, false);
                }
                catch (error) {
                    // intentionally empty
                }
                if (!mapped) {
                    if (device.type === 'Coordinator')
                        return {
                            type: 'device',
                            device: device,
                            mapped: { model: 'Coordinator'},
                            endpoint: device.getEndpoint(1),
                            name: 'Coordinator',
                        };
                    if (device.interviewState != 'IN_PROGRESS') this.emit('stash_unknown_model', `resoveEntity${device.ieeeAddr}`,`Resolve Entity did not manage to find a mapped device for ${device.ieeeAddr} of type ${device.modelID}`);
                    if (device.groupID)
                        return {
                            type: 'group',
                            mapped: device,
                            device,
                            endpoint: device,
                            name: `Group ${device.groupID}`,
                            id: device.groupID,
                            options:{}
                        }
                }
                const options = mapped ? this.localConfig.getOptions(device.ieeeAddr, mapped.model) : {};
                return {
                    type: 'device',
                    device,
                    mapped,
                    endpoint: this.enpdointFromEpName({ device, mapped }, ep),
                    endpoints: device.endpoints,
                    name: this.selectName(mapped?.model, device.modelID, mapped?.zigbeeModel),
                    id: utils.zbIdorIeeetoAdId(this.adapter, device.ieeeAddr, false),
                    options:options,
                };
            }
            else {
                this.error(`resolve_entity failed for ${JSON.stringify(_key)} called from ${(new Error()).stack?.split('\n')[2]?.trim().split(' ')[1]}`);
            }
        }
        catch (error)
        {
            this.error('Resolve entity error: ' + (error && error.message ? error.message : 'no reason given'))
        }
        return undefined;
    }

    async incMsgHandler(message) {
        try {
            if (this.debugActive) this.debug('incoming msg', message);
            const device = await this.herdsman.getDeviceByIeeeAddr(message.srcaddr);
            if (!device) {
                if (this.debugActive) this.debug('Message without device!');
                return;
            }
            // We can't handle devices without modelId.
            if (!device.modelId) {
                if (this.debugActive) this.debug('Message without modelId!');
                return;
            }
            this.event('msg', device.ieeeAddr, message, {
                modelId: device.modelId
            });
        }
        catch (error) {
            this.error('incMsgHandler: ' + (error && error.message ? error.message : 'no error message'));
        }
    }

    // Stop controller
    async stop() {
        // restore the event listeners
        this.spliceDeviceJoinedEvent(false);
        // Call extensions
        try {
            await this.callExtensionMethod('stop', []);
        }
        catch (error) {
            this.error('unable to call extension Method stop: ' + (error && error.message ? error.message : 'no error message'));
        }

        try {
            if (this.herdsmanStarted) {
                await this.permitJoin(0);
                await this.herdsman.stop();
                this.herdsmanStarted = false;
                this.info('zigbecontroller stopped successfully');
                return;
            }
            else this.info('zigbecontroller stopped successfully - ZH was not running');
        } catch (error) {
            this.sendError(error);  // currently does nothing, as sentry is disabled
            if (this.herdsmanStarted) {
                this.error(`Failed to stop zigbee (${error.stack})`);
            } else {
                this.warn(`Failed to stop zigbee during startup`);
            }
        } finally {
            // the libraries are quiet now - nothing more is logged into a stopping adapter
            this.libraryLog.stop();
        }
    }

    async handleDisconnected() {
        this.herdsmanStarted = false;
        this.emit('disconnect');
    }

    connected() {
        return this.herdsmanStarted;
    }

    // Permit join
    async permitJoin(permitTime, devid) {
        if (!this.herdsmanStarted) return false;
        try {
            const starter = this._permitJoinTime > 0? 'Extending open network':'Opening network';
            this._permitJoinTime = permitTime;
            const dId = devid || this._permitJoinDevId
            if (permitTime > 0) {
                this.info(`${starter}${dId ? ' on device ' + dId : ''}.`);
                this.emit('pairing', `${starter}${dId ? 'on device ' + dId : ''}.`);
                // herdsman expects the Device object and opens the network through its networkAddress;
                // the coordinator (networkAddress 0) would open on the coordinator only, so it opens the whole network
                const device = dId ? this.herdsman.getDeviceByIeeeAddr(dId) : undefined;
                await this.herdsman.permitJoin(permitTime, device && device.type !== 'Coordinator' ? device : undefined);
                this._permitJoinDevId = dId;
            }
            else {
                await this.closeNetwork();
                this.info(`Closing network.`);
                this.emit('pairing', `Closing network${this._permitJoinDevId ? ' on '+this._permitJoinDevId : ''}.`)
                this._permitJoinDevId = undefined;
            }
        } catch (error) {
            this._permitJoinTime = 0;
            this._permitJoinDevId = undefined;
            this.sendError(error);  // currently does nothing, as sentry is disabled
            //this.error(`Failed to open the network: ${e.stack}`);
            this.zhError(error, 'Error openeing network');
            return false;
        }
        return true;
    }

    /**
     * Close the network on the coordinator. zigbee-herdsman starts the coordinator with joining
     * allowed (ember: TRUST_CENTER_POLICY ALLOW_JOINS) and its pairing countdown only reports its end
     * with permitJoinChanged(false) - the coordinator keeps accepting joins until permitJoin(0) is
     * sent, which sets it to rejoins only, clears the transient link key and broadcasts
     * 'permit joining 0'. herdsman emits permitJoinChanged(false) from inside that call; the flag
     * keeps handlePermitJoinChanged from closing the network a second time.
     */
    async closeNetwork() {
        this._closingNetwork = true;
        try {
            await this.herdsman.permitJoin(0);
        } finally {
            this._closingNetwork = false;
        }
    }

    async handlePermitJoinChanged(data)
    {
        try {
            if (this.debugActive) this.debug(`Event handlePermitJoinChanged received with ${JSON.stringify(data)}`);
            if (data.permitted) {
                if (!this._permitJoinInterval) {
                    this.emit('pairing',`Pairing possible for ${this._permitJoinTime} seconds`)
                    this.info(`Opened zigbee Network for ${this._permitJoinTime} seconds`)
                    this._permitJoinInterval = setInterval(async () => {
                        this.emit('pairing', 'Pairing time left', this._permitJoinTime);
                        this._permitJoinTime -= 1;
                    }, 1000);
                }
            }
            else if (this._permitJoinInterval) {
                const timestr = this._permitJoinTime > 0 ? ` with ${this._permitJoinTime} second${this._permitJoinTime > 1 ? 's':''} remaining.`: '.';
                this.info(`Closed Zigbee network${timestr}`)
                this.emit('pairing', `Closed network${timestr}`, 0);
                clearInterval(this._permitJoinInterval);
                this._permitJoinInterval = null;
                this._permitJoinTime = 0;
                if (this.herdsmanStarted && !this._closingNetwork) await this.closeNetwork();
            }
        }
        catch (error) {
            this.error(`Error in handlePermitJoinChanged:  ${error.message}`);
        }
    }

    // Remove device
    async remove(deviceID, force) {
        try {
            const device = this.herdsman.getDeviceByIeeeAddr(deviceID);
            if (device) {
                try {
                    await device.removeFromNetwork();
                    //this.herdsman.adapter.removeDevice(device.networkAddress, device.ieeeAddr);
                } catch (error) {
                    this.sendError(error);  // currently does nothing, as sentry is disabled
                    if (error)
                        if (this.debugActive) this.debug(`Failed to remove device. If device is remove is all fine, when not use Force remove`);
                    // skip error if force
                    if (!force) {
                        throw error;
                    } else {
                        if (this.debugActive) this.debug(`Force remove`);
                    }
                }

                try {
                    device.removeFromDatabase();
                } catch (error) {
                    this.sendError(error);
                    // skip error
                    if (error)
                        if (this.debugActive) this.debug(`Failed to remove from DB ${error.stack}`);
                }
                if (this.debugActive) this.debug('Remove successful.');
                this.callExtensionMethod(
                    'onDeviceRemove',
                    [device],
                );
            }
        } catch (error) {
            this.sendError(error);  // currently does nothing, as sentry is disabled
            let message = 'no reason given';
            if (error && error.message) {
                if (error.message.includes('AREQ - ZDO - mgmtLeaveRsp after'))
                    message = `No response to mgmtLeaveRequest from the device - device may be offline.`;
                else
                    message = error.message;

            }
            const msg = `Failed to remove ${deviceID ? 'device ' + "'" + this.deviceLabel(deviceID) + "'" : 'unspecified device'}: ${message}`;
            return { status:false, error:msg};
        } finally {
            if (this.deviceGroups && this.herdsman && !this.herdsman.getDeviceByIeeeAddr(deviceID)) this.deviceGroups.delete(deviceID);
        }
        return {status:true};
    }


    // Zigbee events
    spliceDeviceJoinedEvent(activation) {
        if (this.herdsmanListeners) {
            // take insertedDeviceLeave out first, or the next start adds it to herdsmanListeners and it calls itself
            this.herdsman.removeAllListeners('deviceLeave');
            this.herdsmanListeners.forEach(fn => this.herdsman.on('deviceLeave', fn));
        }
        if (activation) {
            this.herdsmanListeners = this.herdsman.rawListeners('deviceLeave').slice();
            this.herdsman.removeAllListeners('deviceLeave');
            this.herdsman.on('deviceLeave', this.insertedDeviceLeave.bind(this))
        }
    }

    async insertedDeviceLeave(message) {
        this.debug('spliced: insertedDeviceLeave');
        if (this.localConfig.optionExists('ignore_device_delete')) {
            const entity = await this.resolveEntity(message.device || message.ieeeAddr);
            if (entity) {
                if (this.localConfig.getDeviceOption(entity.device.ieeeAddr, entity.mapped?.model, 'ignore_device_delete', true)) {
                    this.warn(`Ignoring device_leave message from '${this.deviceLabel(message.ieeeAddr, entity.mapped?.model)}' (${entity.device.modelID})`);
                    return;
                }
            }
        }
        this.herdsmanListeners.forEach(fn => fn(message));
    }

    // Log label for a device: user-assigned name if set, otherwise the id/address.
    deviceLabel(idOrIeee, model) {
        return devLabel(this.adapter, idOrIeee, model);
    }

    async handleDeviceLeave(message) {
        this.deviceGroups?.delete(message.ieeeAddr);
        try {
            if (this.debugActive) this.debug('handleDeviceLeave', message);
            // zigbee-herdsman removes the device from its database before it emits deviceLeave,
            // so resolveEntity() here can never succeed - it only produced a spurious
            // 'resolve_entity failed' error on every leave. The device is gone; use its IEEE address.
            if (this.adapter.stController.checkDebugDevice(message.ieeeAddr)) {
                this.emit('device_debug', {ID: Date.now(), data: {flag:'dl', states:[{id: '--', value:'--', payload:message}], IO:true},message:`Device '${message.ieeeAddr}' has left the network`});
            }
            else
                this.warn(`Device '${message.ieeeAddr}' left the network`);
            if (message.ieeeAddr) this.noteSeen(message.ieeeAddr, { paired: false });
            this.emit('leave', message.ieeeAddr);
            // Call extensions
            this.callExtensionMethod('onDeviceLeave', [message, undefined]);
        } catch (error) {
            this.sendError(error);  // currently does nothing, as sentry is disabled
            // non-ZH specific error
            this.error(`Failed to handleDeviceLeave ${error && error.message ? error.message : 'no error message given'}`);
        }
    }

    getDeviceGroups(device) {
        if (!this.deviceGroups) {
            const deviceGroups = new Map();
            for (const group of this.herdsman.getGroupsIterator()) {
                for (const member of group.members) {
                    const ieeeAddr = member.getDevice().ieeeAddr;
                    if (!deviceGroups.has(ieeeAddr)) deviceGroups.set(ieeeAddr, new Map());
                    const endpoints = deviceGroups.get(ieeeAddr);
                    if (!endpoints.has(member.ID)) endpoints.set(member.ID, []);
                    endpoints.get(member.ID).push(group);
                }
            }
            this.deviceGroups = deviceGroups;
        }
        return this.deviceGroups.get(device.ieeeAddr);
    }

    updateDeviceGroups(device, group) {
        if (!this.deviceGroups) return;
        const endpoints = this.deviceGroups.get(device.ieeeAddr) || new Map();
        for (const endpoint of device.endpoints) {
            const groups = endpoints.get(endpoint.ID) || [];
            const updated = groups.filter(candidate => (group && candidate !== group) || candidate.hasMember(endpoint));
            if (group && group.hasMember(endpoint) && !updated.includes(group)) updated.push(group);
            if (updated.length) endpoints.set(endpoint.ID, updated);
            else endpoints.delete(endpoint.ID);
        }
        this.deviceGroups.set(device.ieeeAddr, endpoints);
    }

    async withEndpointGroups(endpoint, operation) {
        const pending = this.groupOperations.get(endpoint) || Promise.resolve();
        const result = pending.catch(() => {}).then(operation);
        this.groupOperations.set(endpoint, result);
        try {
            return await result;
        } finally {
            if (this.groupOperations.get(endpoint) === result) this.groupOperations.delete(endpoint);
        }
    }

    async restoreDeviceGroups(device) {
        if (!this.adapter.config.restoreGroupsOnRejoin || !this.herdsmanStarted || !device || device.interviewing || device.interviewState !== 'SUCCESSFUL' || this.restoringGroups.has(device.ieeeAddr)) return;
        if (this.deviceGroups && !this.deviceGroups.get(device.ieeeAddr)?.size) return;
        this.restoringGroups.add(device.ieeeAddr);
        try {
            const entity = await this.resolveEntity(device);
            if (entity?.options?.restoreGroupsOnRejoin !== true) return;
            const endpoints = device.endpoints.filter(endpoint => endpoint.inputClusters.includes(4));
            if (!endpoints.length) return;
            const groups = this.getDeviceGroups(device);
            if (!groups) return;
            for (const endpoint of endpoints) {
                if (!this.herdsmanStarted) return;
                const expected = (groups.get(endpoint.ID) || []).filter(group => this.herdsman.getGroupByID(group.groupID) === group && group.hasMember(endpoint));
                if (!expected.length) continue;
                try {
                    const restoration = this.groupRestoration.then(() => this.withEndpointGroups(endpoint, async () => {
                        if (!this.herdsmanStarted) return;
                        const current = expected.filter(group => this.herdsman.getGroupByID(group.groupID) === group && group.hasMember(endpoint));
                        if (!current.length) return;
                        // Rejoining restores connectivity, but a reset lamp can have forgotten its groups.
                        const response = await endpoint.command('genGroups', 'getMembership', { groupcount: 0, grouplist: [] });
                        if (!Array.isArray(response?.grouplist) || !response.grouplist.every(id => Number.isInteger(id) && id > 0 && id <= 0xffff)) {
                            throw new Error('Invalid group membership response');
                        }
                        for (const group of current) {
                            if (!this.herdsmanStarted) return;
                            if (this.herdsman.getGroupByID(group.groupID) !== group || !group.hasMember(endpoint)) continue;
                            if (!response.grouplist.includes(group.groupID)) {
                                await endpoint.addToGroup(group);
                                this.info(`Restored group ${group.groupID} on '${this.deviceLabel(device.ieeeAddr)}' endpoint ${endpoint.ID}`);
                            }
                        }
                    }));
                    this.groupRestoration = restoration.catch(() => {});
                    await restoration;
                } catch (error) {
                    this.warn(`Failed to restore groups on '${this.deviceLabel(device.ieeeAddr)}' endpoint ${endpoint.ID}: ${error.message || error}`);
                }
            }
        } catch (error) {
            this.warn(`Failed to restore groups on '${this.deviceLabel(device.ieeeAddr)}': ${error.message || error}`);
        } finally {
            this.restoringGroups.delete(device.ieeeAddr);
        }
    }

    async handleDeviceAnnounce(message) {
        if (this.debugActive) this.debug('handleDeviceAnnounce', message);
        const entity = await this.resolveEntity(message.device || message.ieeeAddr);
        const friendlyName = entity ? entity.name : message.ieeeAddr ? message.ieeeAddr : message.device && message.device.ieeeAddr ? message.device.ieeeAddr : 'without data';
        const displayName = entity
            ? utils.deviceDisplayName(entity.device?.ieeeAddr ?? message.ieeeAddr, this.adapter.stController.verifyDeviceName(entity.id, entity.mapped?.model, null))
            : friendlyName;

        const isInterviewed = entity?.device?.interviewState === 'SUCCESSFUL';

        if (!entity) return;
        if (isInterviewed) {
            this.emit('pairing', `Device '${displayName}' announced itself`);
            this.emit('announce', friendlyName, entity?.mapped?.model);
        }
        else {
            this.debug(`ignoring device announcement for ${entity?.device?.modelID ? entity?.device?.modelID : 'unknown model'} due to interview state ${entity?.device?.interviewState} while the network is open.`);
            this.emit('pairing', `ignoring device announcement while interview state is ${entity?.device?.interviewState}`);
            return;
        }

        if (this.adapter.stController.checkDebugDevice(friendlyName)) {
            this.emit('device_debug', {ID: Date.now(), data: {flag:'da', states:[{id: '--', value:'--', payload:message}] , IO:true} ,message:`Device '${displayName}' announced itself`});
        }

        if (this.warnOnDeviceAnnouncement) {
            this.warn(`Device '${displayName}' announced itself${this.readAtAnnounce ? ', trying to read its status' : ''}`);
        } else {
            this.info(`Device '${displayName}' announced itself${this.readAtAnnounce ? ', trying to read its status' : ''}`);
        }

        /*
        if (networkOpen && entity.device && entity.device.modelID && entity.device.interviewState != 'IN_PROGRESS')
        {
            //entity.device.modelID = entity.device._modelID;
            //this.emit('new', entity);
            return;
        }
        */
        try {
            if (entity?.mapped && entity?.device?.interviewState === 'SUCCESSFUL') {
                if (entity.options?.hasOwnProperty('resend_states')) {
                    // trigger setting the states
                    this.emit('resend_states',entity, this.readAtAnnounce );
                }
                else {
                    // no await - the deviceQuery can take significant amount of time. We want to process the zigbee-event before that runs out.
                    if (this.readAtAnnounce) this.deviceQuery(message.device || message.ieeeAddr, Date.now(), false);
                }

                this.callExtensionMethod(
                    'onZigbeeEvent',
                    [{'device': message.device, 'type': 'deviceAnnounce', options: entity.options || {}}, entity ? entity.mapped : null]);
                this.callExtensionMethod('registerDevicePing', [message.device, entity]);
            }
        } catch (error) {
            this.sendError(error);
            this.error(`Failed to handleDeviceAnnounce ${error.stack}`);
        }
    }

    async handleDeviceJoined(message) {
        if (this.debugActive) this.debug('handleDeviceJoined', message);
        const ieeeAddr = message?.device?.ieeeAddr ?? message?.ieeeAddr;
        if (ieeeAddr) this.noteSeen(ieeeAddr, { paired: false });
        try {
            const device = message.device || this.herdsman.getDeviceByIeeeAddr(message.ieeeAddr);
            void this.restoreDeviceGroups(device);
        } catch (error) {
            this.warn(`Failed to restore groups after device join: ${error.message || error}`);
        }
        // this.emit('new', entity);
        //if (entity && entity.mapped) this.callExtensionMethod([message, entity.mapped]);
    }

    async handleDeviceInterview(message) {
        if (this.debugActive) this.debug('handleDeviceInterview',JSON.stringify(message));
        // safeguard: We do not allow to start an interview if the network is not opened
        /*
        if (message.status === 'started' && !this.herdsman.getPermitJoin()) {
            this.warn(`Ignored interview for '${this.devLabel(message.ieeeAddr)}' because the network is closed`);
            return;
        }
        */
        try {
            const entity = await this.resolveEntity(message.device || message.ieeeAddr);
            const friendlyName = `${entity.mapped?.model ?? entity.device?.modelID ?? 'unknown'} (${entity.device?.ieeeAddr ?? message.ieeeAddr ?? '0x0000000000000000'})`;//this.devLabel(entity.device.ieeeAddr, entity.mapped?.model);
            const onZigbeeEventparameters = [message, entity.mapped ? entity.mapped: null];

            switch (message.status) {
                case 'successful': {
                    void this.restoreDeviceGroups(entity.device);
                    this.info(`Successfully interviewed '${friendlyName}'`);
                    const msgArr = [];

                    if (entity.mapped) {
                        const {vendor, description, model} = entity.mapped;
                        this.info(
                            `Device '${friendlyName}' is supported, identified as: ${vendor} ${description} (${model})`
                        );
                        msgArr.push(`firendly name: ${friendlyName}`);
                        if (model) msgArr.push(`model: ${model}`); else msgArr.push(`model: unknown`);

                        if (vendor) msgArr.push(`vendor: ${vendor}`);
                        if (description) msgArr.push(`description: ${description}`);
                        msgArr.push('supported:true');
                        onZigbeeEventparameters[0]={...message,type:'deviceInterview', options: entity.options || {}};
                    } else {
                        if (this.debugActive) this.debug(
                            `Device '${friendlyName}' with Zigbee model '${message.device.modelID}' is NOT supported, ` +
                            `please follow https://www.zigbee2mqtt.io/how_tos/how_to_support_new_devices.html`
                        );
                    }
                    this.emit('pairing', 'Interview successful', msgArr.join(', '));
                    if (entity.device?.ieeeAddr) this.noteSeen(entity.device.ieeeAddr, { paired: true, model: entity.mapped?.model ?? entity.device.modelID });
                    this.emit('new', entity, true);
                    break;
                }
                case 'failed': {
                    if (entity.device?.ieeeAddr) this.noteSeen(entity.device.ieeeAddr, { paired: false, model: entity.device.modelID });
                    this.error(`Failed to interview '${friendlyName}', device has not successfully been paired. Try again !!!!!!!!!! `);
                    this.emit('pairing', 'Interview failed', friendlyName);
                    break;
                }
                default: {
                    if (message.status === 'started') {
                        this.info(`Starting interview of '${friendlyName}'`);
                        this.emit('pairing', 'Interview started', friendlyName);
                    }

                }
            }

            this.callExtensionMethod(
                'onZigbeeEvent',
                onZigbeeEventparameters,
            );
        }
        catch (error) {
            this.error('handleDeviceInterview: ' + (error && error.message ? error.message : 'no error message'));
        }
    }

    async handleMessage(data) {
        if (this.debugActive) {
            this.debug(`handleMessage`, { data: utils.zigbeeMessageData(data) });
        }

        const is = data?.device?.interviewState;
        if (is != 'SUCCESSFUL' && is != 'FAILED') {
            this.debug(`message ${JSON.stringify(data)} received during interview.`)
        }
        const entity = await this.resolveEntity(data?.device ?? data?.ieeeAddr);
        const name = entity?.name ?? data?.device?.ieeeAddr;
        if (this.debugActive) this.debug(
            `Received Zigbee message from '${name}', type '${data?.type}', cluster '${data?.cluster}'` +
            `, data '${JSON.stringify(data?.data)}' from endpoint ${data?.endpoint?.ID}` +
            (data?.groupID != undefined ? ` with groupID ${data?.groupID}` : ``)
        );
        this.event(data?.type, entity, data);
        // Call extensions
        this.callExtensionMethod(
            'onZigbeeEvent',
            [{...data, options:entity?.options ?? {}}, entity ? entity.mapped : null],
        );
    }

    async getMap() {

        const lqis = [];
        const routing = [];
        const errors = [];

        try {
            const MapData = { lqi:{}, routing:{}, sdev:[], edev:[], ddev: []};
            this.info('Collecting Map Data');
            const devIter = this.herdsman.getDevicesIterator((d) => d.type !== 'EndDevice');

            let cnt = 0;
            this.emit('pairing', `Map Devices done:${cnt}`)
            for (const device of devIter)
            {
                cnt++;
                if (this.disabledDevices.has(device.ieeeAddr)) {
                    MapData.ddev.push(device.ieeeAddr);
                    lqis.push({
                        parent: 'undefined',
                        networkAddress: 0,
                        ieeeAddr: device.ieeeAddr,
                        lqi: 'undefined',
                        relationship: 0,
                        depth: 0,
                        status: 'disabled',
                    });
                    continue;
                }
                const entity = await this.resolveEntity(device, 0) ?? { name:'unresolved device', device:device };
                if (entity.name === 'unresolved device' && this.debugActive) {
                    this.debug('resolve Entity failed for ' + "'" + this.deviceLabel(device.ieeeAddr) + "'");
                }

                let attemptRouting = true;

                try {
                    const result = await device.lqi();
                    MapData.sdev.push(`lqi ${device.ieeeAddr}`);
                    MapData.lqi[device.ieeeAddr] = result;
                    const r_arr = Array.isArray(result) ? result : result?.neighbors;
                    if (r_arr) {
                        for (const dev of r_arr) {
                            const ieeeAddr = dev.ieeeAddr || dev.eui64;
                            if (dev !== undefined && ieeeAddr !== '0xffffffffffffffff') {
                                const lq = (dev.linkquality == undefined) ? dev.lqi== undefined ? 0 : dev.lqi : dev.linkquality
                                lqis.push({
                                    parent: (entity ? entity.device.ieeeAddr : undefined),
                                    networkAddress: dev.networkAddress || dev.nwkAddress,
                                    ieeeAddr: ieeeAddr,
                                    lqi: lq,
                                    relationship: dev.relationship,
                                    depth: dev.depth,
                                    status: lq > 0 ? 'online' : 'offline',
                                });
                            }
                        }
                    }
                } catch (error) {
                    MapData.edev.push(device.ieeeAddr);
                    const eReason = (utils.filterZHError(error.message) ??  { status:'fail'}).status;
                    errors.push(`Failed to execute LQI for '${entity?.name ?? 'unresolved device'} (${entity?.device?.modelID ??'unknown'}') : ${eReason}.`);
                    attemptRouting = (eReason != 'Timeout');
                    lqis.push({
                        parent: 'undefined',
                        networkAddress: 0,
                        ieeeAddr: device.ieeeAddr,
                        lqi: 'undefined',
                        relationship: 0,
                        depth: 0,
                        status: 'offline',
                    });
                }

                if (attemptRouting) try {
                    const result = await device.routingTable();
                    const r_arr = Array.isArray(result) ? result : result?.table;
                    MapData.routing[device.ieeeAddr] = result;
                    if (r_arr !== undefined) {
                        for (const dev of r_arr) {
                            routing.push({
                                source: entity.device.ieeeAddr,
                                destination: dev.destinationAddress,
                                nextHop: dev.nextHop ? dev.nextHop: dev.nextHopAddress,
                                status: dev.status,
                            });
                        }
                    }
                } catch (error) {
                    MapData.edev.push(`routing ${device.ieeeAddr}`);
                    if (error) {
                        const eReason  = (utils.filterZHError(error.message) ??  { status:'fail'}).status;
                        errors.push(`Failed to collect routing table for '${entity?.name ?? 'unresolved device'} (${entity?.device?.modelID ?? 'unknown'}') : ${eReason}`);
                    }
                }
                else errors.push(`Omitted collecting routing table for '${entity?.name ?? 'unresolved device'} (${entity?.device?.modelID ??'unknown'}') : LQI timed out`);
                this.emit('pairing', `Map Devices left: ${cnt}`);
            }
            this.emit('pairing', 'Map data collection complete');

            const fs = require('fs');
            fs.writeFileSync(this.adapter.expandFileName('mapdata.json'), JSON.stringify(MapData));

            if (errors.length) {
                this.info(`Map Data collection complete with ${errors.length} issues:`);
                for (const msg of errors)
                    this.info(msg);
            }
            else
                this.info('Map data collection complete');
        } catch (error) {
            this.sendError(error);
            this.error(`Failed to get map: ${safeJsonStringify(error.stack)}`);
        }
        return { lqis, routing, errors };
    }

    processSyncStatesList(deviceId, model, syncStateList) {
        syncStateList.forEach((syncState) => {
            this.emit('acknowledge_state',deviceId, model, syncState.stateDesc, syncState.value);
        });
    }

    // publishing to the zigbee network
    // publish raw zigbee data
    async publish(deviceID, cid, cmd, zclData, cfg, ep, type, callback, zclSeqNum) {
        const entity = await this.resolveEntity(deviceID, ep);
        const device = entity.device;
        const endpoint = entity.endpoint;
        if (!device) {
            this.error(
                `Zigbee cannot publish message to device because '${deviceID}' is not known`
            );
            return;
        }
        if (!endpoint) {
            this.error(
                `Zigbee cannot publish message to endpoint because '${ep}' is not known`
            );
            return;
        }

        if (this.debugActive) this.debug(`Zigbee publish to '${this.deviceLabel(deviceID, entity.mapped?.model)}', ${cid} - cmd ${cmd} - payload ${JSON.stringify(zclData)} - cfg ${JSON.stringify(cfg)} - endpoint ${ep}`);

        if (cfg == null) {
            cfg = {};
        }

        //        try { NO Try/Catach here, this is ONLY called from the developer tab and error handling is done there

        if (type === 'foundation') {
            cfg.disableDefaultResponse = true;
            let result;
            if (cmd === 'configReport') {
                result = await endpoint.configureReporting(cid, zclData, cfg);
            } else if (cmd === 'readReportConfig') {
                result = await endpoint.readReportingConfig(cid, zclData, cfg);
            } else {
                if (cmd === 'read' && !Array.isArray(zclData))
                    result = await endpoint[cmd](cid, Object.keys(zclData), cfg);
                else
                    result = await endpoint[cmd](cid, zclData, cfg);
            }
            callback && callback(undefined, result);
        } else if (type === 'functionalResp') {
            cfg.disableDefaultResponse = false;
            const result = await endpoint.commandResponse(cid, cmd, zclData, cfg, zclSeqNum);
            callback && callback(undefined, result);
        } else {
            cfg.disableDefaultResponse = false;
            const result = await endpoint.command(cid, cmd, zclData, cfg);
            callback && callback(undefined, result);
        }
        /*        }
        catch (error)
        {
            //this.error(`error sending ${type} ${cmd} to endpoint: ${(error && error.message ? error.message : 'no error message')} ${(error && error.stack ? error.stack : 'no call stack')}`)
        }
        */
    }

    getReadKeys(stateDesc, deviceId, model) {
        try {
            const allowedKeys = this.localConfig.getDeviceOption(deviceId, model, 'link_states',false ) || (this.adapter.config.readBrightnessAndState ? ['brightness', 'state'] : undefined);
            if (allowedKeys && stateDesc.readKeys)
                return stateDesc.readKeys.map(function(o) { return { key:o, converter:undefined }}).filter((o)=> allowedKeys.includes(o.key));
            return undefined;
        }
        catch (error) {
            console.warn(`getReadKeys: ${error?.message}`);
        }
    }
    // publish via converter
    //
    async publishFromState(deviceId, model, stateModel, stateList, options, debugID, has_elevated_debug) {

        let isGroup = false;
        //const has_elevated_debug = this.stController.checkDebugDevice(deviceId)

        if (has_elevated_debug)
        {
            const stateNames = stateList.map((state) => state.stateDesc.id);
            const message = `Publishing to '${this.deviceLabel(deviceId, model)}' of model ${model} with ${stateNames.join(', ')}`;
            this.emit('device_debug', { ID:debugID, data: { ID: deviceId, flag: '03', IO:false }, message: message});
        }
        else
            if (this.debugActive) this.debug(`main publishFromState : '${this.deviceLabel(deviceId, model)}' ${model} ${safeJsonStringify(stateList)}`);
        if (model === 'group') {
            isGroup = true;
            deviceId = parseInt(deviceId);
        }
        try {
            const entity = await this.resolveEntity(deviceId);
            if (this.debugActive) this.debug(`entity: '${this.deviceLabel(deviceId, model)}' ${model} ${safeJsonStringify(utils.entityData(entity,{entity:true, device:true, model: true}))}))}`);
            const mappedModel = entity ? entity.mapped : undefined;

            if (!mappedModel) {
                if (this.debugActive) this.debug(`No mapped model for ${model}`);
                if (has_elevated_debug) {
                    const message=`No mapped model '${this.deviceLabel(deviceId, model)}' (model ${model})`;
                    this.emit('device_debug', { ID:debugID, data: { error: 'NOMODEL' , IO:false }, message: message});
                }
                return;
            }

            if (!mappedModel.toZigbee)
            {
                this.error(`No toZigbee in mapped model for ${model}`);
                return;
            }

            const meta = await utils.getMeta(this.adapter, `${utils.zbIdorIeeetoAdId(this.adapter, deviceId, false)}`);

            meta.device= entity.device;
            meta.mapped = model === 'group' ? [] : mappedModel;
            meta.logger = this;
            meta.state = meta.state ?? {};


            for (const changedState of stateList) {
                const stateDesc = changedState.stateDesc;
                const value = changedState.value;

                let converter = undefined;
                let msg_counter = 0;
                if (stateDesc.isOption) {
                    if (has_elevated_debug) {
                        const message = `No converter needed on option state for '${this.deviceLabel(deviceId, model)}' of type ${model}`;
                        this.emit('device_debug', { ID:debugID, data: { flag: `SUCCESS` , IO:false }, message:message});
                    }
                    else
                        if (this.debugActive) this.debug(`No converter needed on option state for '${this.deviceLabel(deviceId, model)}' of type ${model}`);

                    continue;
                }
                // force read for brightness
                const readKeys = this.getReadKeys(stateDesc, deviceId, model);

                for (const c of mappedModel.toZigbee) {
                    if (c === undefined)
                        continue;
                    if (typeof c == 'function') {
                        this.warn(`WARNING: toZigbee has function`)
                        continue;
                    }

                    // no setter available. Cannot set value with this converter
                    if (!c.hasOwnProperty('convertSet')) continue;

                    //if (this.debugActive) this.debug(`Type of toZigbee is '${typeof c}', Contains key ${(c.hasOwnProperty('key')?JSON.stringify(c.key):'false ')}`)
                    if (!c.hasOwnProperty('key')) {

                        // keyless converters (i.e. converters with a function which evaluates the key on call)
                        // will only be used if there is **no other** possible converter
                        if (converter === undefined)
                        {
                            if (readKeys && c.hasOwnProperty('convertGet')) {
                                readKeys.forEach(function(rk) {if (rk.key && rk.converter === undefined) rk.converter = c });
                            }
                            converter = c;
                            if (has_elevated_debug) {
                                const message = `Setting converter to keyless converter for '${this.deviceLabel(deviceId, model)}' of type ${model}`;
                                this.emit('device_debug', { ID:debugID, data: { flag: `s4.${msg_counter}` , IO:false }, message:message});
                            }
                            else
                                if (this.debugActive) this.debug(`Setting converter to keyless converter for '${this.deviceLabel(deviceId, model)}' of type ${model}`);
                            msg_counter++;
                            //
                        }
                        else
                        {
                            if (has_elevated_debug)
                            {
                                const message = `ignoring keyless converter for '${this.deviceLabel(deviceId, model)}' of type ${model}`;
                                this.emit('device_debug', { ID:debugID, data: { flag: `i4.${msg_counter}` , IO:false} , message:message});
                            }
                            else
                                if (this.debugActive) this.debug(`ignoring keyless converter for '${this.deviceLabel(deviceId, model)}' of type ${model}`);
                            msg_counter++;
                        }
                        continue;
                    }
                    if (c.key.includes(stateDesc.prop) || c.key.includes(stateDesc.setattr) || c.key.includes(stateDesc.id))
                    {

                        if (!options?.first_converter || converter == undefined) {
                            const message = `${(converter===undefined?'Setting':'Overriding')}' converter to converter with key(s)'${JSON.stringify(c.key)}}`;
                            if (has_elevated_debug) {
                                this.emit('device_debug', { ID:debugID, data: { flag: `${converter===undefined ? 's' : 'o'}4.${msg_counter}` , IO:false }, message:message});

                            }
                            converter = c;
                            if (options?.first_converter) {
                                if (has_elevated_debug)
                                    this.emit('device_debug', { ID:debugID, data: { flag: `x4` , IO:false }, message:`aborting selection due to "first_converter" option`});
                                break;
                            }
                        }
                    }
                    if (readKeys && c.hasOwnProperty('convertGet')) {
                        readKeys.forEach(function(rk) { if (c.key.includes(rk.key)) rk.converter = c; })
                    }

                }
                if (converter === undefined) {
                    if (stateDesc.isInternalState) {
                        this.emit('acknowledge_state', deviceId, undefined, stateDesc , undefined );
                        return;
                    }
                    const message = `No converter available for '${model}' with key '${stateDesc.id}' `;
                    if (has_elevated_debug) {
                        this.emit('device_debug', { ID:debugID, data: { error: 'NOCONV',states:[{id:stateDesc.id, value:value, payload:'no converter'}] , IO:false }, message:message});
                    }
                    else {
                        this.info(message);
                    }
                    return;
                }

                const preparedValue = (stateDesc.setter) ? stateDesc.setter(value, options) : value;
                const preparedOptions = (stateDesc.setterOpt) ? stateDesc.setterOpt(value, options) : {};

                let syncStateList = [];
                if (stateModel && stateModel.syncStates) {
                    stateModel.syncStates.forEach(syncFunct => {
                        const res = syncFunct(stateDesc, value, options);
                        if (res) {
                            syncStateList = syncStateList.concat(res);
                        }
                    });
                }

                const epName = stateDesc.epname !== undefined ? stateDesc.epname : (stateDesc.prop || stateDesc.id);
                const key = stateDesc.setattr || stateDesc.prop || stateDesc.id;
                const message = `convert ${key} with value ${safeJsonStringify(preparedValue)} and options ${safeJsonStringify(preparedOptions)} for device '${this.deviceLabel(deviceId, model)}' ${stateDesc.epname ? `with Endpoint ${epName}` : 'without Endpoint'}`;
                if (has_elevated_debug) {
                    this.emit('device_debug', { ID:debugID, data: { flag: '04', payload: {key:key, ep: stateDesc.epname, value:preparedValue, options:preparedOptions}, IO:false }, message:message});
                }
                else
                    if (this.debugActive) this.debug(message);

                let target;
                if (model === 'group') {
                    target = entity.mapped;
                    if (this.debugActive) this.debug(`target: ${safeJsonStringify(utils.groupData(target, {group:true}))}`);
                } else {
                    target = await this.resolveEntity(deviceId, epName);
                    target = target.endpoint;
                    if (this.debugActive) this.debug(`target: ${safeJsonStringify(utils.endpointData(target, {}))}`);
                }


                meta.endpoint_name= stateDesc.epname;
                meta.options=preparedOptions;
                meta.message = {[key]: preparedValue};

                const metaStates = utils.getEntryArray(options?.meta_state);
                const metaMessages = utils.getEntryArray(options?.meta_message);
                const brightness = (key === 'brightness') ? Number(value) : undefined;
                for (const metaKey of metaStates) {
                    if (meta.state[metaKey] === undefined) meta.state[metaKey] = '';
                }
                if (metaStates.includes(key)) {
                    meta.state[key] = preparedValue;
                }
                for (const mm of metaMessages) {
                    if (meta.state[mm] != undefined && meta.message[mm] == undefined) meta.message[mm] = meta.state[mm];
                }
                if (meta.message.color) {
                    if (meta.message.color.hue || meta.message.color.saturation) {
                        meta.message.color = {
                            h: meta.message.color.hue ?? 1,
                            s: meta.message.color.saturation ?? 100,
                            v: brightness ?? meta.state.brightness ?? 100
                        }
                    }
                }
                if (meta.state?.color) {
                    if (meta.state.color.hue || meta.state.color.saturation) {
                        meta.state.color = {
                            h: meta.state.color.hue ?? 1,
                            s: meta.state.color.saturation ?? 100,
                            v: brightness ?? meta.state.color.brightness ?? 100
                        }
                    }
                }

                /*
                if (meta.message.brightness && key == 'state') {
                    if (metaMessages.includes('brightness')) {
                        meta.state.offset = -(meta.state.offset ? meta.state.offset : 1)
                        meta.message.brightness += meta.state.offset;
                    }
                    if (meta.state.brightness != undefined) meta.state.brightness = meta.message.brightness;
                }
                */
                const rms = !metaStates.includes('state');

                // new toZigbee
                if (preparedValue !== undefined && Object.keys(meta.message).filter(p => p.startsWith('state')).length > 0) {
                    if (typeof preparedValue === 'number') {
                        meta.message.state = preparedValue > 0 ? 'ON' : 'OFF';
                    } else {
                        meta.message.state = preparedValue;
                    }
                }

                if (preparedOptions !== undefined) {
                    if (preparedOptions.hasOwnProperty('state')) {
                        meta.state.state = preparedOptions.state;
                    }
                }
                let retry = 2;
                let OCnt = 5;

                do
                {
                    try {
                        let offset = 0;

                        if (metaMessages.includes('brightness') && key == 'state' && preparedValue == 'ON') {
                            offset = meta.state.brightness == undefined ? 0 : meta.state.brightness < 127 ? 1 : -1
                        }
                        if (offset) {
                            meta.state.brightness += offset;
                            meta.message.brightness += offset;
                        }
                        if (has_elevated_debug) {
                            const message = `Attempt ${3 - retry} at converting data for ${key} with preparedValue ${JSON.stringify(preparedValue)}, meta.state ${JSON.stringify(meta.state)}, meta.message ${JSON.stringify(meta.message)}`;
                            this.emit('device_debug', { ID:debugID, data: { flag: `0${OCnt++}`, states:[{id:stateDesc.id, value:value, payload:preparedValue, ep:stateDesc.epname}] , IO:false }, message});
                        }
                        let result = await converter.convertSet(target, key, preparedValue, meta);
                        if (options.store_colormode) {
                            if (result?.state?.color_mode)
                                meta.state.color_mode = result.state.color_mode;
                        }
                        if (offset) {
                            meta.state.brightness -= offset;
                            meta.message.brightness -= offset;
                            if (has_elevated_debug) {
                                const message = `meta_message:brightness: attempting to correct brightness: key:'brigthtness', preparedValue ${JSON.stringify(meta.state.brightness)}, meta.state ${JSON.stringify(meta.state)}, meta.message ${JSON.stringify(meta.message)}`;
                                this.emit('device_debug', { ID:debugID, data: { flag: `0${OCnt++}`, states:[{id:'brightness', value:meta.state.brightness, payload:meta.state.brightness, ep:stateDesc.epname}] , IO:false }, message});
                            }
                            result = await converter.convertSet(target, 'brightness', meta.state.brightness, meta)
                        }
                        utils.updateMeta(this.adapter, `${utils.zbIdorIeeetoAdId(this.adapter, deviceId, false)}`,meta, [...metaStates, ...metaMessages, 'color_mode']);
                        const fromObject = false;
                        const preparedObject = null;
                        const message = `convert result ${safeJsonStringify(result)} for device '${this.deviceLabel(deviceId, model)}'`;
                        if (isGroup)
                            this.emit('published', deviceId, model, stateModel, stateList, options, debugID, has_elevated_debug );
                        if (has_elevated_debug) {
                            this.emit('device_debug', { ID:debugID, data: { flag: 'SUCCESS' , IO:false }, message:message});
                        }
                        else
                            if (this.debugActive) this.debug(message);
                        if (result !== undefined) {
                            if (!stateDesc.noack) {
                                this.emit('acknowledge_state', deviceId, model, stateDesc, value );
                            }
                            // process sync state list
                            this.processSyncStatesList(deviceId, model, syncStateList);
                        }
                        else {
                            if (has_elevated_debug) {
                                const stringvalue = fromObject ? safeJsonStringify(preparedObject) : typeof preparedValue == 'object' ? safeJsonStringify(preparedValue) : preparedValue;
                                const message = `Convert does not return a result result for ${key} with ${stringvalue} on device '${this.deviceLabel(deviceId, model)}'.`;
                                this.emit('device_debug', { ID:debugID, data: { flag: `0${OCnt++}` , IO:false }, message:message});
                            }
                        }
                        retry = 0;
                        // the send went through - a stashed send failure for this device is
                        // resolved, the next failure is logged as a fresh error again
                        this.adapter?.stController?.unstashError(`send:${String(deviceId).replace('0x', '')}`);
                        if (readKeys) {
                            for (const readKey of readKeys) {
                                if (readKey.converter) {
                                    const tt = preparedOptions.transition || preparedOptions.transition_time;
                                    const did = deviceId;
                                    const key = readKey.key;
                                    const c = readKey.converter;
                                    setTimeout(async () => {
                                        try {
                                            await c.convertGet(target, key, {device:entity.device}) }
                                        catch (error) {
                                            this.warn(`error reading ${key} from '${this.deviceLabel(deviceId, model)}' : ${error?.message}`);
                                        }
                                    }, tt ? tt * 1000+250 : 1000);
                                }
                            }
                        }
                    } catch (error) {
                        const e = utils.filterZHError(error);
                        if (e.code === 25 && retry > 0) {
                            if (retry > 0) {
                                this.info(`Error ${e.code} on send command to '${this.deviceLabel(deviceId, model)}'. (${retry} tries left.), Error: ${e.status}`);
                                retry--;
                                await new Promise(resolve => this.setTimeout(resolve, 200));
                                continue;
                            }
                        }
                        else {
                            if (e.code >= 0) // herdsman error
                            {
                                this.adapter?.stController?.stashErrors(
                                    `send:${String(deviceId).replace('0x', '')}`,
                                    `Error ${e.code} on send command to '${this.deviceLabel(deviceId, model)}'. Error: ${e.status}`,
                                    false,
                                    3600000);
                            }
                            else this.error(`Error ${error.code} on send command to '${this.deviceLabel(deviceId, model)}'. Error: ${error.message}`);
                            retry = 0;
                            // stash key: repeated send failures to the same device (e.g. while it
                            // is unreachable) are counted instead of logged, until a send succeeds
                            if (has_elevated_debug) {
                                const message = `caught error ${error?.message ?? 'no reason given'} when setting value for device '${this.deviceLabel(deviceId, model)}'.`;
                                this.emit('device_debug', { ID:debugID, data: { error: `EXSET${error.code == 25 ? retry : ''}` , IO:false },message:message});
                            }
                        }
                    }
                } while (retry > 0);


            };


        } catch (err) {
            const message = `No entity for '${this.deviceLabel(deviceId, model)}' : ${err && err.message ? err.message : 'no error message'}`;
            if (has_elevated_debug) {
                this.emit('device_debug', { ID:debugID, data: { error: 'EXPUB' , IO:false }, message:message});
            }
            else this.error(`error EXPUB: ${message}`);
        }
    }

    extractEP(key, endpoints) {
        try {
            if (endpoints) for (const ep of Object.keys(endpoints)) {
                if (key.endsWith('_'+ep)) return { setattr: key.replace('_'+ep, ''), epname:ep }
            }
        }
        catch {
            return {};
        }
        return {};
    }

    // publish via payload
    //
    // This function is introduced to explicitly allow user level scripts to send Commands
    // directly to the zigbee device. It utilizes the zigbee-herdsman-converters to generate
    // the exact zigbee message to be sent and can be used to set device options which are
    // not exposed as states. It serves as a wrapper function for "publishFromState" with
    // extended parameter checking
    //
    // The payload can either be a JSON object or the string representation of a JSON object
    // The following keys are supported in the object:
    // device: name of the device. For a device zigbee.0.0011223344556677 this would be 0011223344556677
    // payload: The data to send to the device as JSON object (key/Value pairs)
    // endpoint: optional: the endpoint to send the data to, if supported.
    // acknowledge: optional: if to update the devices 'send_payload' DP (if present) after successful publish
    async publishPayload(payload, debugID, has_elevated_debug) {
        let payloadObj = {};
        if (typeof payload === 'string') {
            try {
                payloadObj = JSON.parse(payload);
            } catch (e) {
                this.error(`Unable to parse ${safeJsonStringify(payload)}: ${safeJsonStringify(e)}`);
                return {
                    success: false,
                    error: `Unable to parse ${safeJsonStringify(payload)}: ${safeJsonStringify(e)}`
                };
            }
        } else if (typeof payload === 'object') {
            payloadObj = payload;
        } else return { success: false, error: 'illegal type of payload: ' + typeof payload};


        if (payloadObj.hasOwnProperty('device') && payloadObj.hasOwnProperty('payload')) {
            try {
                const isDevice = !payloadObj.device.includes('group_');
                const stateList = [];
                const devID = isDevice ? `0x${payloadObj.device}` : parseInt(payloadObj.device.replace('group_', ''));

                const entity = await this.resolveEntity(devID);
                if (!entity) {
                    this.error(`Device ${safeJsonStringify(payloadObj.device)} not found`);
                    return {success: false, error: `Device ${safeJsonStringify(payloadObj.device)} not found`};
                }
                const mappedModel = entity.mapped;
                if (!mappedModel) {
                    this.error(`No Model for Device ${safeJsonStringify(payloadObj.device)}`);
                    return {success: false, error: `No Model for Device ${safeJsonStringify(payloadObj.device)}`};
                }
                if (typeof payloadObj.payload !== 'object') {
                    this.error(`Illegal payload type for ${safeJsonStringify(payloadObj.device)}`);
                    return {success: false, error: `Illegal payload type for ${safeJsonStringify(payloadObj.device)}`};
                }
                const endpoints = mappedModel && mappedModel.endpoint ? mappedModel.endpoint(entity.device) : null;
                for (const key in payloadObj.payload) {
                    if (payloadObj.payload[key] != undefined) {
                        const datatype = typeof payloadObj.payload[key];
                        const epobj = this.extractEP(key, endpoints);
                        if (payloadObj.endpoint) {
                            epobj.epname = payloadObj.endpoint;
                            delete epobj.setattr;
                        }
                        stateList.push({
                            stateDesc: {
                                id: key,
                                prop: key,
                                role: 'state',
                                type: datatype,
                                noack:true,
                                epname: epobj.epname,
                                setattr: epobj.setattr,
                            },
                            value: payloadObj.payload[key],
                            index: 0,
                            timeout: 0,
                        });
                    }
                }
                try {
                    await this.publishFromState(`0x${payloadObj.device}`, payloadObj.model, payloadObj.stateModel, stateList, payloadObj.options ?? {}, debugID, has_elevated_debug);
                    if (payloadObj.acknowledge) {
                        this.emit('acknowledge_state', payloadObj.device, payloadObj.model, { id:'send_payload' }, undefined);
                    }
                    return {success: true};
                } catch (error) {
                    this.error(`Publish from State: error publishing ${JSON.stringify(payload)} to ${this.deviceLabel(payloadObj.device, mappedModel.model)} : ${error?.message ?? 'no message given'}`);
                    return {success: false, error};
                }
            } catch (e) {
                return {success: false, error: e};
            }
        }

        return {success: false, error: `missing parameter device or payload in message ${JSON.stringify(payload)}`};
    }

    recursiveCollectStates(exposes) {
        const rv = [];
        for (const expose of exposes) {
            if (expose.features && expose.type != 'composite') rv.push(...this.recursiveCollectStates(expose.features));
            const candidate = expose.name ?? expose.property;
            if (candidate) rv.push({key:candidate, epName:expose.endpoint});
        }
        return rv;

    }

    async doDeviceQuery(deviceId, debugID, elevated) {
        const entity = await this.resolveEntity(deviceId);
        const model = entity?.device?.modelID ?? 'unknown';
        if (!(entity?.type === 'device')) return; // not supported

        const mappedModel = entity ? entity.mapped : undefined;

        if (!mappedModel) {
            if (this.debugActive) this.debug(`No mapped model for ${model}`);
            if (elevated) {
                const message=`No mapped model '${this.deviceLabel(deviceId, model)}' (model ${model})`;
                this.emit('device_debug', { ID:debugID, data: { error: 'NOMODEL' , IO:false }, message: message});
            }
            return;
        }
        if (mappedModel.model === 'Coordinator') return; // no states to read for the coordinator

        if (this.debugActive) this.debug(`doDeviceQuery: resolveEntity for entity: '${this.deviceLabel(deviceId)}' is ${safeJsonStringify(utils.entityData(entity, {}))}`);

        if (elevated) {
            const message  = `Device query for '${this.deviceLabel(entity.device.ieeeAddr, mappedModel.model)}' triggered`;
            this.emit('device_debug', { ID:debugID, data: { flag: 'qs' ,states:[{id:'device_query', value:true, payload:'device_query'}], IO:false }, message:message});
        }
        else {
            this.info(`Device query for '${this.deviceLabel(entity.device.ieeeAddr, mappedModel.model)}' started`);
        }
        const meta = await utils.getMeta(this.adapter, `${utils.zbIdorIeeetoAdId(this.adapter, deviceId, false)}`);

        meta.device= entity.device;
        meta.mapped = mappedModel;
        meta.logger = this;
        meta.state = meta.state ?? {};
        meta.publish = function(data) {};

        const source = mappedModel.toZigbee.filter((fz) => fz.hasOwnProperty('convertGet'));
        let read = 0;
        let attempt = 0;
        // exposes is either an Expose[] or a DefinitionExposesFunction - zigbee-herdsman-converters
        // returns the latter as soon as one modern extend contributes device dependent exposes.
        let definitionExposes = mappedModel.exposes;
        if (typeof definitionExposes === 'function') definitionExposes = definitionExposes(entity.device, {});
        const targets = this.recursiveCollectStates(Array.isArray(definitionExposes) ? definitionExposes : []);
        let endmsg = 'completed';
        for (const target of targets) {
            let converter = undefined;

            for (const candidate of source) {
                if (candidate === undefined) continue;
                if (typeof candidate == 'function') {
                    this.warn('function encountered');
                }
                // keyless converters - only to be used if there is no matching keyed converter
                if (!converter && !(candidate.key)) {
                    converter = candidate;
                }
                // the last keyed converter is used.
                if (candidate.key?.includes(target.key))
                    converter = candidate;
            }
            if (target.epName) meta.endpoint_name = target.epName;
            else delete meta.endpoint_name;

            if (!converter) continue;
            attempt++;

            const start = Date.now();
            try {
                const ep = this.enpdointFromEpName(entity, target.epName);
                await converter.convertGet( ep,target.key, meta);
                //await new Promise((resolve) => { setTimeout(resolve, 2000); });
                read++;
                if (elevated) {
                    const message = `reading ${target.key} from Device ${this.deviceLabel(entity.device.ieeeAddr, mappedModel.model)}} ${target.epName ? 'Endpoint '+target.epName : ''} in ${(Date.now()-start)} ms`;
                    this.emit('device_debug', { ID:debugID, data: { flag: `qs${attempt}` , IO:false }, message:message});
                }
            }
            catch (e) {
                const errorcode = utils.filterZHError(e?.message ?? 'no message given');
                if (elevated) {
                    const message = `failed to read ${target.key} from Device ${this.deviceLabel(entity.device.ieeeAddr, mappedModel.model)}} ${target.epName ? 'Endpoint '+target.epName : ''} after ${(Date.now()-start)} ms with error code ${errorcode.code}`;
                    this.emit('device_debug', { ID:debugID, data: { flag: `qe${attempt}` , IO:false }, message:message});
                }
                else {
                    this.warn(`Error while querying device: ${errorcode.code} (${errorcode.status})`);
                    if (this.block_query_error_codes.includes(errorcode.code)) {
                        endmsg = 'aborted';
                        break;
                    }
                }
            }
        }

        if (elevated) {
            const message = `Device query for '${this.deviceLabel(entity.device.ieeeAddr, mappedModel.model)}}' ${endmsg}`;
            this.emit('device_debug', { ID:debugID, data: { flag: 'SUCCESS' , IO:false , payload: `queried ${read} of ${targets.length} possible states` }, message:message});
        }
        else
            this.info(`Device query for '${this.deviceLabel(entity.device.ieeeAddr, mappedModel.model)}' ${endmsg}, read ${read} of ${targets.length} possible states`);

    }

    async deviceQuery(deviceId, debugID, elevated, callback) {
        if (this.deviceQueryActive.includes (deviceId)) {
            this.info(`Device query for '${this.deviceLabel(deviceId)}' is still active.`);
            return;
        }
        this.deviceQueryActive.push(deviceId);
        try {
            await this.doDeviceQuery(deviceId, debugID, elevated);
        }
        catch (e) {
            this.warn(`error in doDeviceQuery for '${this.deviceLabel(deviceId)}': ${e && e.message ? e.message : e}`);
        }
        const idx = this.deviceQueryActive.indexOf(deviceId)
        if (idx > -1)
            this.deviceQueryActive.splice(idx, 1);
        if (callback) callback(deviceId);
    }


    async addDevToGroup(devId, groupId, epid) {
        let entity, group;
        try {
            if (this.debugActive) this.debug(`called addDevToGroup with '${this.deviceLabel(devId)}', ${groupId}, ${epid}`);
            entity = await this.resolveEntity(devId);
            group = (await this.resolveEntity(groupId))?.mapped;
            if (this.debugActive) this.debug(`addDevFromGroup - entity: ${utils.getEntityInfo(entity)}`);
            if (epid != undefined) {
                for (const ep of entity.endpoints) {
                    if (this.debugActive) this.debug(`checking ep ${ep.ID} of '${this.deviceLabel(devId, entity.mapped?.model)}' (${epid})`);
                    if (ep.ID == epid) {
                        if (ep.inputClusters.includes(4) || ep.outputClusters.includes(4)) {
                            if (this.debugActive) this.debug(`adding endpoint ${ep.ID} (${epid}) to group ${groupId}`);
                            await this.withEndpointGroups(ep, () => ep.addToGroup(group));
                        }
                        else this.error(`cluster genGroups not supported for endpoint ${epid} of '${this.deviceLabel(devId, entity.mapped?.model)}'`);
                    }
                }
            } else {
                if (entity.endpoint.inputClusters.includes(4)) {
                    this.info(`adding endpoint ${entity.endpoint.ID} of '${this.deviceLabel(devId, entity.mapped?.model)}' to group`);
                    await this.withEndpointGroups(entity.endpoint, () => entity.endpoint.addToGroup(group));
                } else {
                    let added = false;
                    for (const ep of entity.endpoints) {
                        if (ep.inputClusters.includes(4)) {
                            await this.withEndpointGroups(ep, () => ep.addToGroup(group));
                            added = true;
                            break;
                        }
                    }
                    if (!added) {
                        throw ('cluster genGroups not supported');
                    }
                }
            }
        } catch (error) {
            this.sendError(error);
            this.error(`Exception when trying to Add '${this.deviceLabel(devId)}'  to group ${groupId}`, error);
            return {error: `Failed to add ${devId}  to group ${groupId}: ${JSON.stringify(error)}`};
        } finally {
            if (entity?.device) this.updateDeviceGroups(entity.device, group);
        }
        return {};
    }

    async removeDevFromGroup(devId, groupId, epid) {
        if (this.debugActive) this.debug(`removeDevFromGroup with '${this.deviceLabel(devId)}', ${groupId}, ${epid}`);
        let entity, group; // needed to have access to entity outside in the catch path.
        try {
            entity = await this.resolveEntity(devId);
            group = (await this.resolveEntity(groupId))?.mapped;

            if (group) {
                if (epid != undefined) {
                    for (const ep of entity.endpoints) {
                        if (this.debugActive) this.debug(`checking ep ${ep.ID} of '${this.deviceLabel(devId, entity.mapped?.model)}' (${epid})`);
                        if (ep.ID == epid && (ep.inputClusters.includes(4) || ep.outputClusters.includes(4))) {
                            await this.withEndpointGroups(ep, () => ep.removeFromGroup(group));
                            this.info(`removing endpoint ${ep.ID} of '${this.deviceLabel(devId, entity.mapped?.model)}' from group ${groupId}`);
                        }
                    }
                } else {
                    await this.withEndpointGroups(entity.endpoint, () => entity.endpoint.removeFromGroup(group));
                    this.info(`removing endpoint ${entity.endpoint.ID} of '${this.deviceLabel(devId, entity.mapped?.model)}' from group ${groupId}`);
                }
            }
            else {
                const msg = `Unable to resolve group ${groupId} when removing '${this.deviceLabel(devId, entity.mapped?.model)}' (ep ${epid ? epid : (entity ? entity.endpoint.ID : '')}) from group`
                this.error(msg);
                return {error: msg};
            }

        } catch (error) {
            this.sendError(error);
            const msg = `Exception when trying remove '${this.deviceLabel(devId, entity?.mapped?.model)}' (ep ${epid ? epid : (entity ? entity.endpoint.ID : '')}) from group ${groupId}`
            this.error(msg, error);
            return {error: msg};
        } finally {
            if (entity?.device) this.updateDeviceGroups(entity.device, group);
        }
        return {};
    }

    async removeDevFromAllGroups(devId) {
        let entity;
        try {
            entity = await this.resolveEntity(devId);
            if (this.debugActive) this.debug(`entity: ${safeJsonStringify(entity)}`);
            for (const ep of entity.endpoints) {
                if (ep.inputClusters.includes(4) || ep.outputClusters.includes(4)) {
                    await this.withEndpointGroups(ep, () => ep.removeFromAllGroups());
                }
            }
        } catch (error) {
            this.sendError(error);
            this.error(`Exception when trying remove '${this.deviceLabel(devId)}' from all groups`, error);
            return {error: `Failed to remove dev ${devId} from all groups: ${error}`};
        } finally {
            if (entity?.device) this.updateDeviceGroups(entity.device);
        }
        return {};
    }

    bind(ep, cluster, target, callback) {
        const log = ` ${ep.device.ieeeAddr} - ${cluster}`;
        target = !target ? this.getCoordinator() : target;

        if (this.debugActive) this.debug(`Binding ${log}`);
        try {
            ep.bind(cluster, target, error => {
                if (error) {
                    this.sendError(error);
                    this.error(`Failed to bind ${log} - (${error})`);
                } else {
                    if (this.debugActive) this.debug(`Successfully bound ${log}`);
                }

                callback(error);
            });
        }
        catch (error) {
            callback(error)
        }
    }

    unbind(ep, cluster, target, callback) {
        const log = ` ${ep.device.ieeeAddr} - ${cluster}`;
        target = !target ? this.getCoordinator() : target;

        if (this.debugActive) this.debug(`Unbinding ${log}`);
        try {
            ep.unbind(cluster, target, (error) => {
                if (error) {
                    this.error(`Failed to unbind ${log} - (${error})`);
                } else {
                    if (this.debugActive) this.debug(`Successfully unbound ${log}`);
                }

                callback(error);
            });
        }
        catch (error) {
            callback (error)
        }
    }

    async reset(mode, callback) {
        try {
            await this.herdsman.reset(mode);
            callback && callback();
        } catch (error) {
            this.sendError(error);
            this.error(`Failed to reset ${error.stack}`);
            callback && callback(error);
        }
    }

    async touchlinkReset(permitTime) {
        try {
            await this.herdsman.touchlink.factoryResetFirst();
            this.permitJoin(permitTime);
        } catch (error) {
            this.sendError(error);
            this.error(`Failed to touchlinkReset ${error.stack}`);
        }
    }

    async getChannelsEnergy() {
        const clusterId = ZDO.ClusterId.NWK_UPDATE_REQUEST;
        const result = {};
        try
        {
            // the overhead flag is coordinator specific - false on zstack/zigate/zboss, true on
            // ember/ezsp/deconz - so it has to be taken from the adapter instead of hardcoded
            const payload = ZDO.Buffalo.buildRequest(this.herdsman.adapter.hasZdoMessageOverhead, clusterId, [11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26], 0x05, 1, 0, undefined);
            const scanresult = await this.herdsman.adapter.sendZdo(0x0, 0x0, clusterId , payload, false);
            if (this.debugActive) this.debug(`scanresult is  ${JSON.stringify(scanresult)}`)
            result.energyvalues = scanresult[1].entryList;
            if (this.debugActive) this.debug(`result is  ${JSON.stringify(result)}`)
        }
        catch (error) {
            this.sendError(error);
            this.error(`Failed to scan channels ${error.stack}`);
            result.error = error;

        }
        return result;

    }
}

module.exports = ZigbeeController;
