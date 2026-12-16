/**
 *
 * Zigbee devices adapter
 *
 */
'use strict';

// node components
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const dns = require('node:dns');
const net = require('node:net');

// own components
const safeJsonStringify = require('./lib/json');
// plugins
const SerialListPlugin = require('./lib/pluginSeriallist');
const CommandsPlugin = require('./lib/pluginCommands');
const GroupsPlugin = require('./lib/pluginGroups');
const NetworkMapPlugin = require('./lib/pluginNetworkMap');
const DeveloperPlugin = require('./lib/pluginDeveloper');
const BindingPlugin = require('./lib/pluginBinding');
const OtaPlugin = require('./lib/pluginOta');
const BackupPlugin = require('./lib/pluginBackup');
const DeviceDebug = require('./lib/pluginDeviceDebug');
// libraries
const utils = require('./lib/utils');
const { devLabel } = require('./lib/deviceLabel');
const dmZigbee  = require('./lib/devicemgmt.js');
const localConfig = require('./lib/localConfig');
const ZigbeeController = require('./lib/zigbeecontroller');
const StatesController = require('./lib/statescontroller');
const { healthFindings } = require('./lib/health');

// ioroker components
const adapterCore = require('@iobroker/adapter-core'); // Get common adapter utils
const disallowedDashStates = [
    'link_quality', 'available', 'battery', 'groups', 'device_query',
    'hue_move', 'color_temp_move', 'satuation_move', 'brightness_move', 'brightness_step', 'hue_calibration',
    'msg_from_zigbee', 'send_payload',
];
const modelDefinitions = require('./lib/models.js');


// ZH / ZHC
const zigbeeHerdsmanConverters = require('zigbee-herdsman-converters');
const zigbeeHerdsmanConvertersPackage = require('zigbee-herdsman-converters/package.json')
const zigbeeHerdsmanPackage = require('zigbee-herdsman/package.json')



const E_INFO  = 1;
const E_DEBUG = 2;
const E_WARN  = 3;
const E_ERROR = 4;

/*
const errorCodes = {
    9999: {severity: E_INFO, message: 'No response'},
    233: {severity: E_DEBUG, message: 'MAC NO ACK'},
    205: {severity: E_WARN, message: 'No network route'},
    134: {severity: E_WARN, message: 'Unsupported Attribute'},
};
*/

function isFunction(functionToCheck) {
    return functionToCheck && {}.toString.call(functionToCheck) === '[object Function]';
}

class Zigbee extends adapterCore.Adapter {
    /**
     * @param {Partial<ioBroker.AdapterOptions>} [options={}]
     */
    constructor(options) {
        super(Object.assign(options ?? {}, {
            dirname: __dirname.indexOf('node_modules') !== -1 ? undefined : __dirname,
            name: 'zigbee',
            systemConfig: true,
        }));
        this.zhversion = zigbeeHerdsmanPackage ? zigbeeHerdsmanPackage.version : 'unknown';
        this.zhcversion = zigbeeHerdsmanConvertersPackage ? zigbeeHerdsmanConvertersPackage.version : 'unknown';
        this.on('ready', () => this.onReady());
        this.on('unload', callback => this.onUnload(callback));
        this.on('message', obj => this.onMessage(obj));
        this.uploadRequired = false;

        this.query_device_block = [];
        this.localConfig = new localConfig(this);

        this.stController = new StatesController(this);
        this.stController.on('log', this.onLog.bind(this));
        this.stController.on('acknowledge_state', this.acknowledgeState.bind(this));

        this.deviceManagement = new dmZigbee(this);
        //this.deviceDebug = new DeviceDebug(this);
        this.debugActive = true;
        this.onreadycount = 1;
        this.zigbeeOptions = {};
        // external converters which could not be loaded at the start, for the system health of admin
        this.externalConverterErrors = [];

        this.plugins = [
            //this.deviceDebug,
            new DeviceDebug(this),
            new SerialListPlugin(this),
            new CommandsPlugin(this),
            new GroupsPlugin(this),
            new NetworkMapPlugin(this),
            new DeveloperPlugin(this),
            new BindingPlugin(this),
            new OtaPlugin(this),
            new BackupPlugin(this),
        ];
    }

    async onMessage(obj) {
        if (typeof obj === 'object' && obj.command) {
            switch (obj.command) {
                case 'SendToDevice': {
                    let rv = {
                        success: false,
                        loc: -1,
                    };

                    try {
                        rv = await this.sendPayload(obj.message);
                    } catch (e) {
                        rv.error = e;
                    }

                    // both sendPayload and the catch above can put an Error object here. It has no
                    // enumerable properties, so the serialised reply would arrive as [object Object].
                    if (rv.error) {
                        rv.error = rv.error.message || String(rv.error);
                    }

                    this.sendTo(obj.from, obj.command, rv, obj.callback);
                    break;
                }
                case 'getHealth': {
                    // the system health of admin: from what the adapter knows, nothing is sent to the devices
                    if (obj.callback) {
                        let rv;
                        try {
                            rv = await this.getHealthFindings();
                        } catch (e) {
                            rv = { error: e && e.message ? e.message : String(e) };
                        }
                        this.sendTo(obj.from, obj.command, rv, obj.callback);
                    }
                    break;
                }
            }
        }
    }

    async getHealthFindings() {
        const devices = [];
        const zbController = this.zbController;
        if (zbController && zbController.herdsmanStarted) {
            for (const device of zbController.getClientIterator(false)) {
                if (zbController.disabledDevices.has(device.ieeeAddr)) continue;
                let mapped;
                if (device.interviewState === 'SUCCESSFUL') {
                    try {
                        mapped = await zigbeeHerdsmanConverters.findByDevice(device, false);
                    }
                    catch {
                        // no definition
                    }
                }
                devices.push({
                    id: utils.zbIdorIeeetoAdId(this, device.ieeeAddr, true),
                    label: devLabel(this, device.ieeeAddr, mapped ? mapped.model : device.modelID),
                    modelID: device.modelID,
                    interviewState: device.interviewState,
                    supported: !!mapped,
                });
            }
        }
        return healthFindings({ devices, converterErrors: this.externalConverterErrors });
    }

    sendError(error, message) {
        /* try {
            if (this.supportsFeature && this.supportsFeature('PLUGINS')) {
                const sentryInstance = this.getPluginInstance('sentry');
                if (sentryInstance) {
                    const Sentry = sentryInstance.getSentryObject();
                    if (Sentry) {
                        if (message) {
                            Sentry && Sentry.withScope(scope => scope.addBreadcrumb({
                                type: 'error', // predefined types
                                category: 'error message',
                                level: 'error',
                                message
                            }));
                        }
                        if (typeof error == 'string') {
                            Sentry.captureException(new Error(error));
                        } else {
                            Sentry.captureException(error);
                        }
                    }
                }
            }
        } catch (err) {
            this.log.error(`SentryError : ${message} ${error} ${err} `);
        } */
    }

    // Error-level output of filterError. With a stash key, repeated identical errors
    // (e.g. every failed send to an unreachable device, one per ~5 seconds) are collected
    // by the states controller instead of flooding the log: the first one is logged as an
    // error, the repeats only update the counter shown in the errors view of the admin
    // tab and in info.lasterror. The caller clears the key once the cause is resolved.
    logFilteredError(stashKey, text, error, timeout) {
        if (stashKey && this.stController) {
            this.stController.stashErrors(stashKey, text, error, timeout);
        } else {
            this.log.error(text);
        }
    }

    async onReady() {

        const dbActive = await this.getForeignState(`system.adapter.${this.namespace}.logLevel`);
        this.debugActive = (dbActive && dbActive.val === 'debug');
        this.log.info('Adapter ready - starting subsystems. Adapter is running in '+(dbActive?.val ?? 'unknown')+ ' mode.');
        // external converters
        this.applyExternalConverters();

        this.subscribeStates('*');
        this.subscribeForeignStates(`system.adapter.${this.namespace}.logLevel`)
        // set connection false before connect to zigbee
        this.setState('info.connection', false, true);
        // prime the device name cache before the zigbee subsystem starts logging, so devLabel
        // resolves the stored (default) device names from the first log line on
        await this.stController.loadDeviceNameCache();
        this.zigbeeOptions = this.getZigbeeOptions();
        this.zbController = new ZigbeeController(this);

        this.zbController.on('log', this.onLog.bind(this));
        this.zbController.on('ready', this.onZigbeeAdapterReady.bind(this));
        this.zbController.on('disconnect', this.onZigbeeAdapterDisconnected.bind(this));
        this.zbController.on('new', this.newDevice.bind(this));
        //
        // !!AE: on a new device, we want to update the DM cache without needing a full getDevices
        //
        this.zbController.on('leave', this.stController.leaveDevice.bind(this.stController));
        // the device manager serves its list from a 10 second cache, so drop it here - otherwise the
        // tile of the departed device outlives its object by that much
        //
        // !!AE: This needs fixing  - we do not want to invalidate the cache, we want to remove the device.
        //
        this.zbController.on('leave', () => this.deviceManagement.invalidateDeviceCache());
        this.zbController.on('announce', this.stController.announceDevice.bind(this));
        this.zbController.on('pairing', this.onPairing.bind(this));
        this.zbController.on('event', this.stController.onZigbeeEvent.bind(this.stController));
        this.zbController.on('msg', this.stController.onZigbeeEvent.bind(this.stController));
        this.zbController.on('publish', this.stController.publishToState.bind(this.stController));
        this.stController.on('send_payload', this.zbController.publishPayload.bind(this.zbController));
        this.stController.on('zb_devicecommand', this.zbController.zbDeviceCommand.bind(this.zbController));
        this.stController.on('changed', this.zbController.publishFromState.bind(this.zbController));
        this.zbController.on('resend_states', this.stController.handleStateResend.bind(this.stController));
        this.stController.on('device_query', this.zbController.deviceQuery.bind(this.zbController));
        this.zbController.on('acknowledge_state', this.acknowledgeState.bind(this));
        //this.zbController.on('stash_error', this.stController.stashErrors.bind(this.stController));
        //this.zbController.on('unstash_error', this.stController.stashErrors.bind(this.stController));
        this.zbController.on('stash_unknown_model', this.stController.stashUnknownModel.bind(this.stController));

        this.zbController.configure(this.zigbeeOptions);
        this.zbController.debugActive = this.debugActive;
        this.stController.debugActive = this.debugActive;
        await this.callPluginMethod('configure', [this.zigbeeOptions]);

        // elevated debug handling
        // this.deviceDebug.start(this.stController, this.zbController);
        this.reconnectDelay =  this.config.reconnectDelay || 10;

        this.reconnectCounter = this.config.reconnectCount;
        if (this.config.autostart) {
            this.log.info('Autostart Zigbee subsystem');
            this.doConnect();
        }
        else this.log.warn('Zigbee autostart option not set - omitting start of zigbee subsystem!');
    }
    updateDebugLevel(state) {
        const dbActive = state === 'debug';
        this.debugActive = dbActive;
        this.stController.debugActive = dbActive;
        this.zbController.debugActive = dbActive;
        this.log.info('Change of log level while running to ' + state);
    }

    sandboxAdd(sandbox, item, module, isNamed) {
        const multipleItems = item.split(',');
        const message = `Adding code from '${module}'`;
        if (!module.match(new RegExp(`/${sandbox.zhclibBase}/`)))
            module = module.replace(/zigbee-herdsman-converters\//, `${sandbox.zhclibBase}/`);
        try {
            const m = require(module);
            for(const singleItem of multipleItems) {
                const sti = singleItem.trim();
                if (m.hasOwnProperty(sti)) {
                    sandbox[sti] = m[sti];
                    if (m[sti]) {
                        if (isFunction(m[sti])) this.log.info(`Adding code from '${module}' as '${sti}' (function) to sandbox -- success`)
                        else this.log.info(`Adding code from '${module}' as '${sti}' (${typeof m[sti]} to sandbox -- success`);
                    }
                    else this.log.info(`Adding code from '${module}' as '${sti}' (undefined) to sandbox -- possible failure`);
                }
                else {
                    sandbox[sti] = m;
                    if (m) this.log.info(`Adding '${module}' as ${sti} (${typeof m}) toi sandbox -- success`);
                    else this.log.info(`Adding '${module}' as ${sti} (undefined) to sandbox -- possiblefailure`);
                }
            }
        }
        catch (error) {
            this.log.warn(`${message} -- failed: ${error && error.message ? error.message : 'no reason given'}`);
        }
    }

    SandboxRequire(sandbox, items, isNamed) {
        if (!items) return true;
        for (const item of items) {
            const modulePath = item[2].replace(/['"]/gm, '');

            const ZHCComponentMatch = modulePath.match(/\/(lib|converters|devices)\/(.+)/)

            if (ZHCComponentMatch) {
                const fullModulePath = '.' + path.sep + path.join('.',sandbox.zhclibBase, ZHCComponentMatch[1], ZHCComponentMatch[2]);
                this.sandboxAdd(sandbox, item[1], fullModulePath, isNamed);
                continue;
            }
            this.sandboxAdd(sandbox, item[1], modulePath);

        }
        return true;
    }

    checkExternalConverterExists(fn) {
        if (fs.existsSync(fn)) return fn;
        const fnD = this.expandFileName(fn)
        if (fs.existsSync(fnD)) return fnD;
        const fnL = path.join('converters', fn)
        if (fs.existsSync(fnL)) return fnL;
        this.log.error(`unable to load ${fn} - checked ${path.resolve(fn)}, ${path.resolve(fnD)} and ${path.resolve(fnL)}`);
        return false;
    }



    * getExternalDefinition() {

        if (this.config.external === undefined) {
            return;
        }
        const zhcPackageFn = require.resolve('zigbee-herdsman-converters/package.json');
        const zhcBaseDir = path.relative('.',path.dirname(zhcPackageFn));
        const extfiles = this.config.external.split(';');
        for (const moduleName of extfiles) {
            if (!moduleName) continue;
            const ZHCP = zigbeeHerdsmanConvertersPackage;
            const sandbox = {
                require,
                module: {},
                zhclibBase : path.join(zhcBaseDir,(ZHCP && ZHCP.exports && ZHCP.exports['.'] ? path.dirname(ZHCP.exports['.']) : ''))
            };

            const mN = this.checkExternalConverterExists(moduleName.trim());
            if (!mN) this.externalConverterErrors.push({ file: moduleName.trim(), kind: 'notFound' });

            if (mN) {
                const converterCode = fs.readFileSync(mN, {encoding: 'utf8'}).toString();
                let converterLoaded = true;
                let modifiedCode = converterCode.replace(/\s+\/\/.+/gm, ''); // remove all lines starting with // (with the exception of the first.)
                modifiedCode = modifiedCode.replace(/^\/\/.+/gm, ''); // remove the fist line if it starts with //

                converterLoaded &= this.SandboxRequire(sandbox,[...modifiedCode.matchAll(/import\s+\*\s+as\s+(\S+)\s+from\s+(\S+);/gm)]);
                modifiedCode = modifiedCode.replace(/import\s+\*\s+as\s+\S+\s+from\s+\S+;/gm, '')

                converterLoaded &= this.SandboxRequire(sandbox,[...modifiedCode.matchAll(/import\s+\{(.+)\}\s+from\s+(\S+);/gm)], true);
                modifiedCode = modifiedCode.replace(/import\s+\{.+\}\s+from\s+\S+;/gm, '');

                converterLoaded &= this.SandboxRequire(sandbox,[...modifiedCode.matchAll(/import\s+(.+)\s+from\s+(\S+);/gm)]);
                modifiedCode = modifiedCode.replace(/import\s+.+\s+from\s+\S+;/gm, '');

                converterLoaded &= this.SandboxRequire(sandbox,[...modifiedCode.matchAll(/const\s+\{(.+)\}\s+=\s+require\((.+)\)/gm)], true);
                modifiedCode = modifiedCode.replace(/const\s+\{.+\}\s+=\s+require\(.+\)/gm, '');

                converterLoaded &= this.SandboxRequire(sandbox,[...modifiedCode.matchAll(/const\s+(\S+)\s+=\s+require\((.+)\)/gm)]);
                modifiedCode = modifiedCode.replace(/const\s+\S+\s+=\s+require\(.+\)/gm, '');

                for(const component of modifiedCode.matchAll(/const (.+):(.+)=/gm)) {
                    modifiedCode = modifiedCode.replace(component[0], `const ${component[1]} = `);
                }
                modifiedCode = modifiedCode.replace(/export .+ +/gm, 'module.exports = ');

                if (modifiedCode.indexOf('module.exports') < 0) {
                    converterLoaded = false;
                    this.log.error(`converter does not export any converter array, please add 'module.exports' statement to ${mN}`);
                    this.externalConverterErrors.push({ file: mN, kind: 'noExport' });
                }
                if (converterLoaded) {
                    try {
                        this.log.warn('Trying to run sandbox for ' + mN);
                        vm.runInNewContext(modifiedCode, sandbox);
                        const sandboxResult = sandbox.module.exports;
                        const converter = Array.isArray(sandboxResult) ? sandboxResult : [sandboxResult];

                        for (const item of converter) {
                            if (item.hasOwnProperty('icon')) {
                                if (!item.icon.toLowerCase().startsWith('http') && !item.useadaptericon)
                                    item.icon = path.join(path.dirname(mN), item.icon);
                            }
                            const rtz = utils.removeFromArray(item.toZigbee);
                            const rfz = utils.removeFromArray(item.fromZigbee);
                            const rtzfzmsg = [];
                            if (rtz) rtzfzmsg.push(`${rtz} unknown entr${rtz>1?'ies' : 'y'} in toZigbee`);
                            if (rfz) rtzfzmsg.push(`${rfz} unknown entr${rtz>1?'ies' : 'y'} in fromZigbee`);
                            this.log.info(`Model ${item.model} defined ${rtz+rfz ? 'with '+ rtzfzmsg.join(' and ') + ' ' : ''}in external converter ${mN}`);
                        }
                        yield converter;
                    }
                    catch (e) {
                        this.log.error(`Unable to apply converter from module: ${mN} - the code does not run: ${e}`);
                        this.externalConverterErrors.push({ file: mN, kind: 'error', error: e && e.message ? e.message : String(e) });
                    }
                }
                else
                    this.log.info(`Ignoring converter from module: ${mN} - see warn messages for reason`);

            }
        }
    }

    applyExternalConverters() {
        this.externalConverterErrors = [];
        for (const definition of this.getExternalDefinition()) {
            const toAdd = definition;
            try {
                for (const item of toAdd) {
                    delete item['homeassistant'];
                    const t = Date.now();
                    if (zigbeeHerdsmanConverters.hasOwnProperty('addExternalDefinition')) {
                        zigbeeHerdsmanConverters.addExternalDefinition(item);
                        this.log.info(`added external converter using addExternalDefinition (${Date.now()-t} ms)`)
                    }
                    else if (zigbeeHerdsmanConverters.hasOwnProperty('addDefinition')) {
                        zigbeeHerdsmanConverters.addDefinition(item);
                        this.log.info(`added external converter using addDefinition (${Date.now()-t} ms)`);
                    }
                }
            } catch (e) {
                this.log.error(`unable to apply external converter for ${JSON.stringify(toAdd.model)}: ${e && e.message ? e.message : 'no error message available'}`);
            }
        }
    }

    async testConnect(message) {
        const response = {};
        if (this.reconnectTimer) this.clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
        const zo = message?.zigbeeOptions ?? {};
        if (message.start) {
            try {
                const keys = Object.keys(zo);
                if (keys) {
                    this.logToPairing(`overriding zigbee options with:`);
                    for (const k of keys) {
                        this.logToPairing(`${k} : ${zo[k]}`)
                    }
                }
                this.zbController.configure(this.getZigbeeOptions(zo));
                response.status = await this.doConnect(true);
                if (!response.status) response.error = { message: 'Unable to start the Zigbee Network. Please check the previous messages.'}
                return response;
            }
            catch (error) {
                try {
                    await this.zbController.stopHerdsman();
                }
                catch {
                    // intentionally empty
                }
                return { status:false, error };
            }
        }
        else try {
            await this.zbController.stopHerdsman();
            return { status:true };
        } catch (error) {
            return { status:true, error };
        }
    }

    async doConnect(noReconnect) {

        let debugversion = '';
        try {
            const DebugIdentify = require('./debugidentify');
            debugversion = DebugIdentify.ReportIdentifier();
        } catch {
            debugversion = 'npm ...';
        }

        // installed version
        let gitVers = '';
        try {
            if (noReconnect) this.logToPairing(`Starting Adapter ${debugversion}`);
            this.log.info(`Starting Adapter ${debugversion}`);

            const obj = await this.getForeignObjectAsync(`system.adapter.${this.namespace}`);
            gitVers = (obj?.common?.installedFrom ?? 'unknown').replace('tarball', 'commint');
            if (noReconnect) this.logToPairing(`Installed Version: ${gitVers} (Converters ${zigbeeHerdsmanConvertersPackage.version} Herdsman ${zigbeeHerdsmanPackage.version})`);
            this.log.info(`Installed Version: ${gitVers} (Converters ${zigbeeHerdsmanConvertersPackage.version} Herdsman ${zigbeeHerdsmanPackage.version})`);
            const result = await this.zbController.start(noReconnect);
        } catch (error) {
            this.setState('info.connection', false, true);
            this.logToPairing(`Failed to start Zigbee: ${error && error.message ? error.message : 'no message given'}`)
            this.log.error(`Failed to start Zigbee: ${error && error.message ? error.message : 'no message given'}`);
            this.sendError(error, `Failed to start Zigbee`);
            if (noReconnect) return false;

            if (this.reconnectCounter > 0) {
                this.tryToReconnect();
            }
        }
        return true;
    }

    UploadRequired(status) {
        this.uploadRequired = (typeof status === 'boolean' ? status : this.uploadRequired) ;
        return status;
    }

    async onZigbeeAdapterDisconnected() {
        this.reconnectCounter = this.config?.reconnectCount ?? 5;
        this.reconnectDelay = this.config?.reconnectDelay ?? 10;
        this.log.error('Adapter disconnected, stopping');
        this.sendError('Adapter disconnected, stopping');
        this.setState('info.connection', false, true);
        await this.zbController.stop();
        await this.callPluginMethod('stop');
        this.log.warn('Adapter stopped');
        this.tryToReconnect();
    }

    async tryToReconnect() {
        this.reconnectTimer = this.setTimeout(async () => {
            try {
                const result = await this.testConnection(this.config.port)
                if (result.error) {
                    this.tryToReconnect();
                    return;
                }
                if (this.config.port.includes('tcp://')) {
                    // Controller connect though Wi-Fi.
                    // Unlikely USB dongle, connection broken may only cause user unplugged the dongle,
                    // Wi-Fi connected gateway is possible that device connection is broken caused by
                    // AP issue or Zigbee gateway power is turned off unexpectedly.
                    // So try to reconnect gateway every 10 seconds all the time.
                    this.log.info(`Try to reconnect.`);
                } else {
                    this.log.info(`Try to reconnect. ${this.reconnectCounter} attempts left`);
                    this.reconnectCounter -= 1;
                }
                const probePause = Number(this.config.reconnectProbeDelay) || 0;
                if (probePause > 0 && utils.getNetAddress(this.config.port).host) {
                    // testConnection() has just opened and closed a probe socket. Some network coordinators
                    // (XZG / cod.m CZC firmware) ignore a connection that arrives within a few ms after a
                    // closed one, so zigbee-herdsman would wait for a ping that never comes (#3020).
                    await this.delay(Math.min(probePause, 5000));
                }
                this.doConnect();
            } catch (error) {
                this.log.warn(`error ${error?.message ?? 'unknown'} in tryToReconnect`);
                this.tryToReconnect();
            }
        }, this.reconnectDelay * 1000); // every 10 seconds
    }


    async testConnection(address, interactive) {

        function InteractivePairingMessage(msg, t) {
            if (interactive) t.logToPairing(msg);
            t.log.debug(msg);
        }

        this.log.debug(`Test connection for ${address}`);
        const strMsg = '';

        if (address) {
            const netAddress = utils.getNetAddress(address);
            if (netAddress && netAddress.host) {
                const netConnectPromise = new Promise((resolve) => {
                    InteractivePairingMessage(`attempting dns lookup for ${netAddress.host}`, this);
                    dns.lookup(netAddress.host, (err, ip, _) => {
                        if (err) {
                            resolve({error:`Unable to resolve name: ${err && err.message ? err.message : 'no message'}`});
                            return;
                        }
                        InteractivePairingMessage(`dns lookup for ${address} produced ${ip}`, this );
                        const client = new net.Socket();
                        InteractivePairingMessage(`attempting to connect to ${ip} port ${netAddress.port ? netAddress.port : 80}`, this);
                        client.connect(netAddress.port, ip, () => {
                            client.destroy()
                            InteractivePairingMessage(`connected successfully to connect to ${ip} port ${netAddress.port ? netAddress.port : 80}`, this);
                            resolve({});
                        })
                        client.on('error', (error) => {
                            resolve({error:`unable to connect to ${ip} port ${netAddress.port ? netAddress.port : 80} : ${error && error.message ? error.message : 'no message given'}`});
                        });
                    })
                });
                return await netConnectPromise;
            }
            else
            {
                const serialConnectPromise = new Promise((resolve) => {
                    try {
                        const port =address.trim();
                        InteractivePairingMessage(`reading access rights for ${port}`, this);
                        fs.access(port, fs.constants.R_OK | fs.constants.W_OK, (error) => {
                            if (error) {
                                resolve({error:`unable to access ${port} : ${error && error.message ? error.message : 'no message given'}`});
                                return;
                            }
                            InteractivePairingMessage(`read and write access available for ${port}`, this);
                            resolve({});
                        });
                    }
                    catch (error) {
                        resolve({error:`File access error: ${error && error.message ? error.message : 'no message given'}`});
                    }
                });
                return await serialConnectPromise;
            }
        }
        return {error: `missing parameter: address`};
    }

    async onZigbeeAdapterReady() {
        this.reconnectTimer && this.clearTimeout(this.reconnectTimer);
        this.log.info(`Zigbee started`);
        // https://github.com/ioBroker/ioBroker.zigbee/issues/668
        const extPanIdFix = this.config.extPanIdFix ? this.config.extPanIdFix : false;
        if (!extPanIdFix) {
            const configExtPanId = this.config.extPanID ? `0x${this.config.extPanID.toLowerCase()}` : '0xdddddddddddddddd';
            let networkExtPanId = (await this.zbController.herdsman.getNetworkParameters()).extendedPanID;
            let needChange = false;
            this.log.info(`Config value ${configExtPanId} : Network value ${networkExtPanId}`);
            const adapterType = this.config.adapterType || 'zstack';
            if (adapterType === 'zstack') {
                if (configExtPanId !== networkExtPanId) {
                    try {
                        // try to read from nvram
                        const result = await this.zbController.herdsman.adapter.znp.request(
                            1, // Subsystem.SYS
                            'osalNvRead',
                            {
                                id: 45, // EXTENDED_PAN_ID
                                len: 0x08,
                                offset: 0x00,
                            },
                            null, [
                                0, // ZnpCommandStatus.SUCCESS
                                2, // ZnpCommandStatus.INVALID_PARAM
                            ]
                        );
                        const nwExtPanId = `0x${result.payload.value.reverse().toString('hex')}`;
                        if (this.debugActive) this.log.debug(`Config value ${configExtPanId} : nw value ${nwExtPanId}`);
                        this.logToPairing(`Config value ${configExtPanId} : nw value ${nwExtPanId}`)
                        if (configExtPanId !== nwExtPanId) {
                            networkExtPanId = nwExtPanId;
                            needChange = true;
                        }
                    } catch (e) {
                        const msg = `Unable to apply ExtPanID changes: ${e}`;
                        this.log.error(msg);
                        this.logToPairing(msg)
                        needChange = false;
                    }
                } else {
                    needChange = true;
                }
            }
            if (needChange) {
                // need change config value and mark that fix is applied
                if (this.debugActive) this.log.debug(`Fix extPanId value to ${networkExtPanId}. And restart adapter.`);
                this.updateConfig({extPanID: networkExtPanId.substr(2), extPanIdFix: true});
            } else {
                // only mark that fix is applied
                if (this.debugActive) this.log.debug(`Fix without changes. And restart adapter.`);
                this.updateConfig({extPanIdFix: true});
            }
        }

        if (this.zigbeeOptions.isSerial) this.registerUsedResourceWrapper(`serialPort`, this.zigbeeOptions?.sp?.port ?? '');

        await this.setState('info.connection', true, true);

        for (const id of await this.syncAllDeviceStates(false)) {
            try {
                this.log.info(`removing object for device ${id} - it is no longer in the zigbee database`);
                await this.delObjectAsync(id.substring(2), { recursive:true })
            }
            catch {
                this.log.warn(`error removing ${id}`)
            }
        }

        this.stController.updateCoordinatorIEEE(await this.zbController.getCoordinatorIeee());

        await this.callPluginMethod('start', [this.zbController, this.stController]);
    }

    async syncDeviceState(device, rebuild) {
        try {
            if (rebuild) {
                const hM = await zigbeeHerdsmanConverters.findByDevice(device);
                await this.stController.AddModelFromHerdsman(device, hM ? hM.model : device.modelID);
            }
            // remove from the Adapter device list

            // if it has a mapped model - update its states
            const entity = await this.zbController.resolveEntity(device);
            if (entity) {
                const model = entity.mapped ? entity.mapped.model : entity.device.modelID;
                await this.stController.updateDev(utils.zbIdorIeeetoAdId(this, device.ieeeAddr, false), entity.name, model);
                await this.stController.syncDevStates(device, model);
            }
            else (this.log.debug('resolveEntity returned no entity'));
        }
        finally {
            // after a rebuild the model was registered here - messages of the device are processed again,
            // whether it succeeded or not (the plain sync registers nothing, newDevice() does that)
            if (rebuild && device?.ieeeAddr) this.stController.deviceRegistered(device.ieeeAddr);
        }
    }

    async syncAllDeviceStates(rebuildStates) {
        this.stController.CleanupRequired(false);
        if (rebuildStates) this.stController.clearModelDefinitions();
        const devicesFromObjects = (await this.getDevicesAsync()).filter(item => item.native.id.length ==16).map((item) => `0x${item.native.id}`);
        const devicesFromDB = this.zbController.getClientIterator(false);
        const promises = [];
        for (const device of devicesFromDB) {
            const idx = devicesFromObjects.indexOf(device.ieeeAddr);
            if (idx > -1) devicesFromObjects.splice(idx, 1);
            promises.push(this.syncDeviceState(device, rebuildStates));
        }
        Promise.allSettled(promises);
        // return the devices in the adapter namespace which do not link to an active zigbee device.
        return devicesFromObjects;
    }

    acknowledgeState(deviceId, model, stateDesc, value) {
        const stateId = `${utils.zbIdorIeeetoAdId(this, deviceId, true)}.${stateDesc.id}`;
        /*const stateId = (model === 'group' ?
            `${this.namespace}.group_${deviceId}.${stateDesc.id}` :
            `${this.namespace}.${deviceId.replace('0x', '')}.${stateDesc.id}`); */
        if (value === undefined) {
            try {
                this.getState(stateId, (err, state) => {
                    if (!err && state?.hasOwnProperty('val')) this.setState(stateId,  state.val, true)
                });
            }
            catch (error) {
                this.log.warn(`Error acknowledging ${stateId} without value: ${error && error.message ? error.message : 'no reason given'}`);
            }
        }
        else {
            try {
                this.setState(stateId, value, true);
            }
            catch (error) {
                this.log.warn(`Error acknowledging ${stateId} with value ${JSON.stringify(value)}: ${error && error.message ? error.message : 'no reason given'}`);
            }
        }
    }

    async sendPayload(payload) {
        return await this.zbController.publishPayload(payload);
    }


    // Registers a device (model definition, device and state objects). Messages the device sends in the
    // meantime are dropped in onZigbeeEvent() until this is through - so the release must happen in every case.
    async newDevice(entity, fromInterview) {
        try {
            await this.registerDevice(entity, fromInterview);
        }
        finally {
            if (entity?.device?.ieeeAddr) this.stController.deviceRegistered(entity.device.ieeeAddr);
        }
    }

    async registerDevice(entity, fromInterview) {

        const device = entity.device;
        const model = (entity.mapped) ? entity.mapped.model : device.modelID;
        this.log.debug(`New device event: ${safeJsonStringify(utils.entityData(entity))}`);
        if (!entity.mapped && device.interviewState !== 'IN_PROGRESS') {
            const msg = `New device: '${devLabel(this, device.ieeeAddr, model)}' does not have a known model. please provide an external converter for '${device.modelID}'.`;
            this.log.warn(msg);
            this.logToPairing(msg, true);
        }
        await this.stController.AddModelFromHerdsman(entity.device, model);
        if (fromInterview) {
            this.zbController.callExtensionMethod(
                'onZigbeeEvent',
                [{'device': entity.device, 'type': 'start', options: entity.options || {}}, entity ? entity.mapped : null]);
        }
        if (device) {
            this.getObjectAsync(utils.zbIdorIeeetoAdId(this, device.ieeeAddr, false), (_err, obj) => {
                if (!obj) this.logToPairing(`New device joined '${devLabel(this, device.ieeeAddr, model)}' model ${model}`, true);
            });
            const model = (entity.mapped) ? entity.mapped.model : entity.device.modelID;
            if (this.debugActive) this.log.debug(`new device '${devLabel(this, device.ieeeAddr, model)}' ${device.networkAddress} ${model} `);
            await this.stController.updateDev(utils.zbIdorIeeetoAdId(this, device.ieeeAddr, false), entity.name, model);
            await this.stController.syncDevStates(device, model);
        }
    }

    /*

    leaveDevice(ieeeAddr) {
        if (this.debugActive) this.log.debug(`Leave device event: '${devLabel(this, ieeeAddr)}'`);
        if (ieeeAddr) {
            const devId = zbIdorIeeetoAdId(this, ieeeAddr, false);
            if (this.debugActive) this.log.debug(`Delete device '${devLabel(this, devId)}' from iobroker.`);
            this.stController.deleteObj(devId);
        }
    }

    */
    async callPluginMethod(method, parameters) {
        for (const plugin of this.plugins) {
            if (plugin[method]) {
                try {
                    if (parameters !== undefined) {
                        await plugin[method](...parameters);
                    } else {
                        await plugin[method]();
                    }
                } catch (error) {
                    if (error && !error.hasOwnProperty('code')) {
                        this.log.error(`Failed to call '${plugin.constructor.name}' '${method}' (${error.stack})`);
                        this.sendError(error, `Failed to call '${plugin.constructor.name}' '${method}'`);
                    }
                    throw error;
                }
            }
        }
    }

    /**
     * @param {() => void} callback
     */
    async onUnload(callback) {
        try {
            this.log.info(`Halting zigbee adapter. Restart delay is at least ${this.ioPack.common.stopTimeout / 1000} seconds.`)
            this.setState('info.connection', false, true);
            const chain = [];
            this.log.info('cleaning everything up');
            await this.callPluginMethod('stop');
            if (this.stController) chain.push(this.stController.stop());
            if (this.zbController) chain.push(this.zbController.stop());
            await Promise.all(chain);
            this.log.info('cleanup successful');
            callback();
        } catch (error) {
            if (error) {
                this.log.error(`Unload error (${error.stack})`);
            }
            this.sendError(error, `Unload error`);
            callback();
        }
    }

    getNvBackup(dbDir) {
        try {
            const nvbackup = fs.readFileSync(`${dbDir}/nvbackup.json`);
            return JSON.parse(nvbackup)
        } catch {
            return {}
        }

    }

    getZigbeeOptions(overrideOptions) {
        const override = overrideOptions ?? {};
        // file path for db
        const dbDir = this.expandFileName('');

        if (this.systemConfig && !fs.existsSync(dbDir)) {
            try {
                fs.mkdirSync(dbDir);
            } catch (e) {
                this.log.error(`Cannot create directory ${dbDir}: ${e}`);
                this.sendError(`Cannot create directory ${dbDir}: ${e}`);
            }
        }
        const port = override.port ? override.port : this.config.port;
        if (!port) {
            this.log.error('Serial port not selected! Go to settings page.');
            this.sendError('Serial port not selected! Go to settings page.');
        }


        const nvbackup = this.getNvBackup(dbDir);
        if (this.config.extPanID.toLowerCase() == nvbackup.extended_pan_id) this.log.warn('possible reversed ExtPanID');

        const panID = parseInt(override.panID ? override.panID : this.config.panID ? this.config.panID : 0x1a62);
        const channel =  parseInt(override.channel ? override.channel : this.config.channel ? this.config.channel : 11);
        const precfgkey = override.precfgkey ? override.precfgkey : this.config.precfgkey;
        const extPanId = override.extPanID ? override.extPanID : this.config.extPanID.toLowerCase() == nvbackup.extended_pan_id ? utils.reverseByteString(this.config.extPanID) : this.config.extPanID;
        const adapterType = override.adapterType ? override.adapterType : this.config.adapterType || 'zstack';
        // https://github.com/ioBroker/ioBroker.zigbee/issues/668
        const extPanIdFix = this.config.extPanIdFix ? this.config.extPanIdFix : false;
        const baudRate = parseInt(override.baudRate ? override.baudRate : this.config.baudRate ? this.config.baudRate : 115200);

        const setRtscts = override.flowCTRL ? override.flowCTRL : this.config.flowCTRL ? this.config.flowCTRL : false;

        return {
            net: {
                panId: panID,
                extPanId: utils.stringToByteArray(extPanId, true),
                channelList: [channel],
                precfgkey: utils.stringToByteArray(precfgkey),
            },
            sp: {
                port: port,
                baudRate: baudRate,
                rtscts: setRtscts,
                adapter: adapterType,
            },
            isSerial: !(port ?? '').toLowerCase().startsWith('tcp'),
            transmitpower: this.transmitPower,
            dbDir: dbDir,
            dbPath: 'shepherd.db',
            backupPath: 'nvbackup.json',
            localConfigPath: 'LocalOverrides.json',
            disableLed: this.config.disableLed,
            disablePing: (this.config.pingCluster=='off'),
            transmitPower: this.config.transmitPower,
            disableBackup: this.config.disableBackup,
            extPanIdFix: extPanIdFix,
            startWithInconsistent: override.startWithInconsistent ? override.startWithInconsistent: this.config.startWithInconsistent || false,
            availableUpdateTime:this.config.availableUpdateTime,
        };
    }

    onPairing(message, data) {
        if (Number.isInteger(data)) {
            this.setState('info.pairingCountdown', data, true);
        }
        if (data === 0) {
            // set pairing mode off
            this.setState('info.pairingMode', false, true);
        }
        if (data) {
            this.logToPairing(`${message}: ${typeof data === 'string' ? data: data.toString()}`);
        } else {
            this.logToPairing(`${message}`);
        }
    }

    logToPairing(message) {
        this.setState('info.pairingMessage', message, true);
    }

    expandFileName(fn) {
        return path.join(this.getDataFolder(), fn);
    }

    getDataFolder() {
        const datapath=this.namespace.replace('.','_');
        return path.join(adapterCore.getAbsoluteInstanceDataDir(this).replace(this.namespace, datapath));
    }

    onLog(level, msg, data) {
        if (msg) {
            let logger = this.log.info;
            switch (level) {
                case 'error':
                    logger = this.log.error;
                    if (data)
                        data = data.toString();
                    if (this.ErrorMessagesToPairing)
                        this.logToPairing(`Error: ${msg}. ${data}`, true);
                    this.sendError(`Error: ${msg}. ${data}`);
                    break;
                case 'debug':
                    logger = this.log.debug;
                    break;
                case 'info':
                    logger = this.log.info;
                    break;
                case 'warn':
                    logger = this.log.warn;
                    break;
            }
            if (data) {
                if (typeof data === 'string') {
                    logger(`${msg}. ${data}`);
                } else {
                    logger(`${msg}. ${safeJsonStringify(data)}`);
                }
            } else {
                logger(msg);
            }
        }
    }
    async appendDevicesWithoutObjects(devices, client) {
        const entity = await this.zbController.resolveEntity(client.ieeeAddr);
        if (!entity || !entity.device) {
            return;
        }
        const exists = devices.find((dev) => (dev._id && entity.device.ieeeAddr === utils.adIdtoZbIdorIeee(this, dev._id)));
        if (!exists) {
            const coordinatorData = {
                _id : `${this.namespace}.${entity.device.ieeeAddr.substring(2)}`,
                paired: true,
                info: this.buildDeviceInfo(entity),
                native: { id: entity.device.ieeeAddr.substring(2) },
                mapped : { model: client.modelID || client.type || 'NotSet' },
                statesDev: [],
            };
            if (entity.name === 'Coordinator') {
                coordinatorData.icon = 'zigbee.png';
                coordinatorData.common = { name: 'Coordinator', type: 'Coordinator'  };
                coordinatorData.info.coordinatorData = await this.getCoordinatorInfo();
            } else {
                coordinatorData.common = { name: entity.mapped?.model || 'unknown', type: entity.type  };
                coordinatorData.icon= 'img/unknown.png';
            }
            devices.push(coordinatorData);
        }
    }

    buildDeviceInfo(entity) {
        function getKey(object, value) {
            try {
                for (const key of Object.keys(object)) {
                    if (object[key] == value) {
                        return key;
                    }
                }
            }
            catch {
                return undefined;
            }
            return undefined;

        }

        function haveBindableClusters(clusters) {
            //const nonBindableClusters = [25,33, 4096];
            const BindableClusters = [4,5,6,8,768];
            if (Array.isArray(clusters)) {
                return (clusters.filter((candidate) => BindableClusters.includes(candidate)).length > 0);
            }
            return false;
        }
        const rv = {};
        try {
            rv.device = {
                modelZigbee:entity.device.modelID,
                type:entity.device.type,
                ieee:entity.device.ieeeAddr || entity.device.groupID,
                nwk:entity.device.networkAddress || 0,
                manuf_id:entity.device.maufacturerID,
                manuf_name:entity.device.manufacturerName,
                manufacturer:entity.mapped?.vendor,
                power:entity.device.powerSource,
                app_version:entity.device.applicationVersion,
                hard_version:entity.device.hardwareVersion,
                zcl_version:entity.device.zclVersion,
                stack_version:entity.device.stack_version,
                date_code:entity.device.dateCode,
                build:entity.device.softwareBuildID,
                interviewstate:entity.device.interviewState || 'UNKNOWN',
                BindSource: false,
                isGroupable: false,
            }
            rv.endpoints = [];
            let dBindSource = false;
            let disGroupable = false;
            for (const ep_idx in entity.endpoints) {
                const ep = entity.endpoints[ep_idx];
                const bindable = haveBindableClusters(ep.outputClusters);
                dBindSource |= bindable;
                rv.endpoints.push({
                    ID:ep.ID,
                    epName: entity.mapped?.endpoint ? getKey(entity.mapped?.endpoint(entity.device), ep.ID) : ep.ID,
                    profile:ep.profileID,
                    input_clusters:ep.inputClusters,
                    output_clusters:ep.outputClusters,
                    BindSource: Boolean(bindable),
                })
                disGroupable |= ep.inputClusters.includes(4);
            }
            rv.device.isGroupable = Boolean(disGroupable);
            rv.device.BindSource = Boolean(dBindSource);
            if (entity.mapped) {
                rv.mapped = {
                    model:entity.mapped.model,
                    readKeys: [],
                    type:entity.device.type,
                    description:entity.mapped.description,
                    hasLegacyDef:modelDefinitions.hasLegacyDevice(entity.mapped.model),
                    hasState:modelDefinitions.hasStateExpose(entity.mapped.model),
                    //fingerprint:JSON.stringify(device.mapped.fingerprint),
                    vendor:entity.mapped.vendor,
                    hasOnEvent:entity.mapped.onEvent != undefined,
                    hasConfigure:entity.mapped.configure != undefined,
                    icon:`img/${entity.mapped.model.replace(/\//g, '-')}.png`,
                    legacyIcon: modelDefinitions.getIconforLegacyModel(entity.mapped.model),
                    options:[],
                }
                rv.mapped.optionExposes = entity?.mapped?.options ?? [];
                for (const option of rv.mapped.optionExposes) {
                    if (option.name) {
                        rv.mapped.options.push(option.name);
                    }
                }
                try {
                    rv.mapped.readKeys = (typeof entity?.mapped?.exposes === 'function') ? entity.mapped.exposes(entity.device) : (entity?.mapped?.exposes || []).find((e) => e.type == 'light') != undefined;
                }
                catch {
                    // no action
                }
            }
            else {
                rv.mapped = {
                    model:entity.name,
                    type: entity.device.type,
                    description:entity.name,
                    vendor:'not set',
                    hasOnEvent: false,
                    hasConfigure: false,
                    options:[],
                }
            }
        }
        catch (error) {
            if (entity && entity.name === 'Coordinator') {
                return rv;
            }
            const dev = entity ? entity.device || {} : {}
            const msg = entity ? `device '${devLabel(this, dev.ieeeAddr, entity.mapped?.model)}' (${dev.ieeeAddr}, NWK ${dev.networkAddres}, ID: ${dev.ID})` : 'undefined device';
            this.log.warn(`Error ${error && error.message ? error.message + ' ' : ''}building device info for ${msg}`);
        }
        return rv;
    }

    async fillInfo(device, entity, device_stateDefs, all_states, models) {
        const reg_a = /\(.*\)/;
        const reg_b = /Indicates .* the/;
        device.statesDef = (device_stateDefs || []).filter(stateDef => {
            const sid = stateDef._id.replace(this.namespace + '.', '');
            const names = sid.split('.');
            if (stateDef.common.color || names.length > 2) return false;
            return !disallowedDashStates.includes(names.pop());
        }).map(stateDef => {
            const name = (stateDef?.common?.name  ?? '').replace(device.common.name, '');
            // replace state
            return {
                id: stateDef._id,
                name: name.slice(0,256).replace(reg_a, '').replace(reg_b, `The`),
                type: stateDef.common.type,
                read: stateDef.common.read,
                write: stateDef.common.write,
                val: all_states[stateDef._id] ? all_states[stateDef._id].val : undefined,
                role: stateDef.common.role,
                unit: stateDef.common.unit,
                states: stateDef.common.states,
                category: stateDef.native?.category,
                isEvent: stateDef.common.isEvent ?? false,
            };
        });


        device.info = this.buildDeviceInfo(entity);

        const UID = models.UIDbyModel[device.info?.mapped?.model || 'unknown'] || `m_${Object.keys(models.UIDbyModel).length}`;
        if (models.byUID.hasOwnProperty(UID)) {
            models.byUID[UID].devices.push(device);
        }
        else {
            models.byUID[UID] = {
                model:device.info.mapped,
                availableOptions : [...device.info?.mapped?.options || [], ...['use_legacy_model']],
                setOptions: this.stController.localConfig.getByModel(device.info?.mapped?.model || 'unknown') || [],
                devices: [device],
            };
            if (!models.byUID[UID].model.type)
                models.byUID[UID].model.type = 'Group';
            models.UIDbyModel[device.info?.mapped?.model || 'unknown'] = UID;
        }
        // check configuration
        try {
            if (device.info) {
                const result = await this.zbController.callExtensionMethod(
                    'shouldConfigure',
                    [device.info.device, device.info.mapped],
                );
                if (result.length > 0) device.isConfigured = !result[0];
                device.paired = true;
            } else device.paired = false;
        } catch (error) {
            this.log.warn(`error calling shouldConfigure: ${error?.message ?? 'no error message'}`);
        }
    }

    async handleGroupforInfo(group, groups) {
        group.icon = 'img/group_1.png';
        group.vendor = 'ioBroker';
        // get group members and store them
        const match = /zigbee\.\d+\.group_([0-9]+)/.exec(group._id);
        if (match && match.length > 1) {
            const groupID = Number(match[1]);
            const groupmembers = await this.zbController.getGroupMembersFromController(groupID);
            //this.debug(`group members for group ${groupID}: ${JSON.stringify(groupmembers)}`);
            if (groupmembers && groupmembers.length > 0) {
                const memberinfo = [];
                for (const member of groupmembers) {
                    if (member && typeof member.ieee === 'string') {
                        const memberId = utils.zbIdorIeeetoAdId(this, member.ieee, false);
                        const device = await this.getObjectAsync(utils.zbIdorIeeetoAdId(this, member.ieee, true));
                        const item = groups[memberId] || { groups:[], gep: { }};
                        const gep = item.gep[member.epid] || [];

                        if (!item.groups.includes(groupID)) item.groups.push(groupID);
                        if (!gep.includes(`${groupID}`)) gep.push(`${groupID}`);
                        item.gep[member.epid] = gep;
                        groups[memberId] = item;
                        memberinfo.push({
                            ieee:member.ieee,
                            epid:member.epid,
                            model:member.model,
                            device:device? device.common.name:'unknown'
                        });
                    }
                }
                group.memberinfo = memberinfo;
                this.log.debug(`memberinfo for ${match[1]}: ${JSON.stringify(group.memberinfo)}`);
            }
        }
    }

    async getDeviceInformation(id) {
        const roomsEnum = await this.getEnumsAsync('enum.rooms') || {};
        const objects = (id ? [await this.getObjectAsync(id)] : await this.getDevicesAsync());
        const all_states = id ? await this.getStatesAsync(id + '.*') : await this.getStatesAsync('*');
        const all_stateDefs = id ? await this.getStatesOfAsync(id) : await this.getStatesOfAsync();

        const groups = {};
        const PromiseChain = [];
        const models = { byUID : {}, UIDbyModel: {} };
        // Only objects which still have a device in the zigbee database are reported. The list is
        // built from the ioBroker objects, so a device which just left the network is still in it:
        // leaveDevice() deletes the object without awaiting it, and the device is gone from the
        // database first. Such an object must not become a tile - the device is not part of the
        // network any more. Nothing is stranded by leaving it out: the object is already being
        // deleted, and anything left over from a failed delete is removed on the next start
        // (onReady removes every object which no longer links to an active device).
        const deviceObjects = [];
        for (const deviceObject of objects) {
            if (!deviceObject) {
                // getObjectAsync returns null once the object is gone, which is the same race seen
                // from the single device side: the admin asks for a device whose object has just
                // been deleted.
                this.log.debug(`no object for the requested device '${id}' - not listing it`);
                continue;
            }
            const zbId = utils.getZbId(deviceObject._id);
            const entity = await this.zbController.resolveEntity(zbId);
            if (!entity) {
                this.log.debug(`${deviceObject._id} has no device in the zigbee database - not listing it`);
                continue;
            }
            deviceObjects.push(deviceObject);
            if (deviceObject._id.indexOf('group') > -1) {
                PromiseChain.push(this.handleGroupforInfo(deviceObject, groups));
            }
            else {
                const modelDesc = await modelDefinitions.findModel(deviceObject.common.type, entity?.device?.ieeeAddr,entity?.mapped?.legacy);
                deviceObject.icon = (modelDesc?.icon) ? modelDesc.icon : 'img/unknown.png';
                if (modelDesc?.vendor) deviceObject.vendor = modelDesc.vendor;
                const arr = (modelDesc?.states || []).filter((s) => Array.isArray(s.readKeys)).map((s)=> s.readKeys).flat();
                if (arr.length > 0) deviceObject.readKeys = arr;
                deviceObject.legacyIcon = modelDefinitions.getIconforLegacyModel(deviceObject.common.type);
                const lq_state = all_states[`${deviceObject._id}.link_quality`];
                deviceObject.link_quality = lq_state ? lq_state.val : -1;
                deviceObject.link_quality_lc = lq_state ? lq_state.lc : undefined;
                const battery_state = all_states[`${deviceObject._id}.battery`];
                deviceObject.battery = battery_state ? battery_state.val : undefined;

            }
            deviceObject.rooms = [];
            const rooms = roomsEnum['enum.rooms'] || {};
            for (const room of Object.keys(rooms)) {
                if (!rooms.hasOwnProperty(room) ||
                    !rooms[room] ||
                    !rooms[room].common ||
                    !rooms[room].common.members
                ) {
                    continue;
                }
                if (rooms[room].common.members.includes(deviceObject._id)) {
                    deviceObject.rooms.push(rooms[room].common.name);
                }
            }
            PromiseChain.push(this.fillInfo(deviceObject, entity, all_stateDefs.filter(item => item._id.startsWith(deviceObject._id)),all_states, models));
        }
        if (!id) {
            for (const client of this.zbController.getClientIterator(true)) {
                PromiseChain.push(this.appendDevicesWithoutObjects(deviceObjects,client));
            }
        }

        await Promise.all(PromiseChain);

        for (const groupmember in groups) {
            const device = deviceObjects.find(dev => (groupmember === dev.native.id));
            if (device) {
                device.groups = groups[groupmember].groups;
                device.groups_by_ep = groups[groupmember].gep;
            }
        }


        this.log.debug(`getDevices contains ${deviceObjects.length} Devices`);
        return { deviceObjects, models };
    }

    async getCoordinatorInfo() {
        const coordinatorinfo = {
            installSource: 'IADefault_1',
            channel: '-1',
            port: 'Default_1',
            installedVersion: 'Default_1',
            type: 'Default_1',
            revision: 'unknown',
            version: 'unknown',
            herdsman: this.zhversion,
            converters: this.zhcversion,
        };

        const coordinatorVersion =  this.zbController && this.zbController.herdsmanStarted ? await this.zbController.herdsman.getCoordinatorVersion() : {};
        const coordinatorCandidates = this.zbController && this.zbController.herdsmanStarted ? await this.zbController.herdsman?.getDevicesByType('Coordinator') ?? [] : [];
        if (coordinatorCandidates.length == 0) coordinatorinfo.ieee = '0x0000000000000000';
        else coordinatorinfo.ieee = coordinatorCandidates[0]?.ieeeAddr ?? '0xffffffffffffffff';

        const obj = await this.getForeignObjectAsync(`system.adapter.${this.namespace}`);
        if (obj) {
            if (obj.common.installedFrom && obj.common.installedFrom.includes('://')) {
                const instFrom = obj.common.installedFrom;
                coordinatorinfo.installSource = instFrom.replace('tarball', 'commit');
            } else {
                coordinatorinfo.installSource = obj.common.installedFrom;
            }
        }
        try {
            coordinatorinfo.port = obj.native.port;
            coordinatorinfo.type = obj.native.adapterType;
            coordinatorinfo.channel = obj.native.channel;
            coordinatorinfo.autostart = this.config.autostart;
            coordinatorinfo.installedVersion = obj.common.version;
            if (coordinatorVersion && coordinatorVersion.type && coordinatorVersion.meta) {
                coordinatorinfo.type = coordinatorVersion.type;
                const meta = coordinatorVersion.meta;
                if (typeof meta == 'object') {
                    if (meta.hasOwnProperty('revision')) {
                        coordinatorinfo.revision = meta.revision;
                    }
                    let vt = 'x-';
                    if (meta.hasOwnProperty('transportrev')) {
                        vt = meta.transportrev + '-';
                    }
                    if (meta.hasOwnProperty('product')) {
                        vt = vt + meta.product + '.';
                    } else {
                        vt = vt + 'x.';
                    }
                    if (meta.hasOwnProperty('majorrel')) {
                        vt = vt + meta.majorrel + '.';
                    } else {
                        vt = vt + 'x.';
                    }
                    if (meta.hasOwnProperty('minorrel')) {
                        vt = vt + meta.minorrel + '.';
                    } else {
                        vt = vt + 'x.';
                    }
                    if (meta.hasOwnProperty('maintrel')) {
                        vt = vt + meta.maintrel + '.';
                    } else {
                        vt = vt + 'x.';
                    }
                    coordinatorinfo.version = vt;
                }
                else {
                    coordinatorinfo.version = 'illegal data';
                    coordinatorinfo.revision = 'illegal data';
                }
            }
            else {
                coordinatorinfo.version = this.config.autostart ? 'not connected' : 'autostart not set';
                coordinatorinfo.revision = this.config.autostart ? 'not connected' : 'autostart not set';
            }
        } catch (error) {
            this.log.warn(`exception raised in getCoordinatorInfo: ${error?.message ?? error}`);
        }

        this.log.debug(`getCoordinatorInfo result: ${JSON.stringify(coordinatorinfo)}`);
        this.stController.updateCoordinatorIEEE(coordinatorinfo.ieee);
        return coordinatorinfo;
    }

    /**
     * Report a resource this instance uses to js-controller, which lists it per host and warns when it is used twice.
     * Does nothing on a js-controller without the registry.
     *
     * @param {ioBroker.Adapter} adapter the adapter instance
     * @param {'tcpPort' | 'udpPort' | 'serialPort'} type the resource type
     * @param {Record<string, string | number>} data the resource, e.g. { port: '/dev/ttyACM0' }
     * @returns {Promise<boolean>} true if js-controller registered it
     */
    async registerUsedResourceWrapper(type, data) {
        const USED_RESOURCES_FEATURE = 'CONTROLLER_USED_RESOURCES';
        if (typeof this.supportsFeature !== 'function') return false;
        if (this.supportsFeature(USED_RESOURCES_FEATURE)) {
            try {
                await this.registerUsedResource(type, data);
                return true;
            } catch (err) {
                this.log.warn(`Cannot report the used ${type} ${JSON.stringify(data)} to js-controller: ${err.message}`);
                return false;
            }
        }
    }



}




if (module && module.parent) {
    /**
     * @param {Partial<ioBroker.AdapterOptions>} [options={}]
     */
    module.exports = (options) => new Zigbee(options);
} else {
    // or start the instance directly
    new Zigbee();
}
