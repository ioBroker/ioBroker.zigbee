'use strict';

/** Feature flag of js-controller 8+, which keeps the used resources (ports, serial ports, ...) per host */
const USED_RESOURCES_FEATURE = 'CONTROLLER_USED_RESOURCES';

/**
 * Report a resource this instance uses to js-controller, which lists it per host and warns when it is used twice.
 * Does nothing on a js-controller without the registry.
 *
 * @param {ioBroker.Adapter} adapter the adapter instance
 * @param {'tcpPort' | 'udpPort' | 'serialPort'} type the resource type
 * @param {Record<string, string | number>} data the resource, e.g. { port: '/dev/ttyACM0' }
 * @returns {Promise<boolean>} true if js-controller registered it
 */
async function registerUsedResource(adapter, type, data) {
    if (
        typeof adapter.registerUsedResource !== 'function' ||
        typeof adapter.supportsFeature !== 'function' ||
        !adapter.supportsFeature(USED_RESOURCES_FEATURE)
    ) {
        return false;
    }
    try {
        await adapter.registerUsedResource(type, data);
        return true;
    } catch (err) {
        adapter.log.warn(`Cannot report the used ${type} ${JSON.stringify(data)} to js-controller: ${err.message}`);
        return false;
    }
}

module.exports = { registerUsedResource };
