'use strict';

// Regression test for device pictures missing after an adapter upgrade (#3098).
//
// The target file name of a picture is derived from the model, so several models can share one picture
// url but need different files. downloadIcon() remembered the url instead of the target file, so only
// one of these files was downloaded per adapter start.
//
// Runs the real StatesController against a stubbed adapter; no hardware, no network.
// Run:  node --test test/iconDownload.test.js

const Module = require('node:module');
const { EventEmitter } = require('node:events');
const { describe, it } = require('node:test');
const assert = require('node:assert');

// statescontroller.js needs herdsman, the converters and the model definitions only for the device
// handling; stub them so the test does not need the dependency tree.
const originalLoad = Module._load;
let StatesController;
try {
    Module._load = function (request, ...args) {
        if (request === 'zigbee-herdsman' || request === 'zigbee-herdsman-converters/lib/utils') return {};
        if (request === './models') return { commonStates: [] };
        return originalLoad.call(this, request, ...args);
    };
    StatesController = require('../lib/statescontroller');
} finally {
    Module._load = originalLoad;
}

const ICON_URL = 'https://www.zigbee2mqtt.io/images/devices/NAS-WR01B.png';

function makeController() {
    const files = [];
    const downloads = [];
    const adapter = new EventEmitter();
    adapter.name = 'zigbee';
    adapter.namespace = 'zigbee.0';
    adapter.config = {};
    adapter.localConfig = {};
    adapter.fileExists = (namespace, target, callback) => setImmediate(() => callback(null, files.includes(target)));
    adapter.writeFile = (namespace, target, data, callback) => {
        files.push(target);
        callback(null);
    };
    const controller = new StatesController(adapter);
    controller.downloadImageWithHttp = async (url) => {
        downloads.push(url);
        // keep the download pending for a while, like a real request
        await new Promise((resolve) => setImmediate(resolve));
        return Buffer.from('image');
    };
    return { controller, files, downloads };
}

// downloadIconToAdmin() is fire and forget, so give the callbacks and the download time to finish
async function settle() {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
}

describe('icon download', () => {
    it('downloads every target file, even if the models share one url', async () => {
        const { controller, files, downloads } = makeController();

        controller.downloadIconToAdmin(ICON_URL, 'img/NAS-WR01B.png');
        controller.downloadIconToAdmin(ICON_URL, 'img/TS011F_plug_1.png');
        await settle();

        assert.deepStrictEqual(downloads, [ICON_URL, ICON_URL]);
        assert.deepStrictEqual(files, ['img/NAS-WR01B.png', 'img/TS011F_plug_1.png']);
    });

    it('downloads the same target file only once', async () => {
        const { controller, files, downloads } = makeController();

        // two devices of the same model: the second request arrives before the file is written
        controller.downloadIconToAdmin(ICON_URL, 'img/NAS-WR01B.png');
        controller.downloadIconToAdmin(ICON_URL, 'img/NAS-WR01B.png');
        await settle();

        assert.deepStrictEqual(downloads, [ICON_URL]);
        assert.deepStrictEqual(files, ['img/NAS-WR01B.png']);
    });
});
