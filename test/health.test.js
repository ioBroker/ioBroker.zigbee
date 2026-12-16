'use strict';

// Test of the findings for the system health of admin (message getHealth, see lib/health.js).
// The adapter part runs the real Zigbee class from main.js against a stubbed @iobroker/adapter-core; no hardware.
// Run:  node --test test/health.test.js

const Module = require('node:module');
const { EventEmitter } = require('node:events');
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { healthFindings } = require('../lib/health');

// main.js imports @iobroker/adapter-core; stub it so require() does not pull in js-controller
class FakeAdapterBase extends EventEmitter {
    constructor() {
        super();
        this.name = 'zigbee';
        this.namespace = 'zigbee.0';
        this.config = {};
        this.log = { debug() {}, info() {}, warn() {}, error() {}, level: 'info' };
    }
}

const origLoad = Module._load;
Module._load = function (request, ...rest) {
    if (request === '@iobroker/adapter-core') return { Adapter: FakeAdapterBase };
    return origLoad.call(this, request, ...rest);
};

const factory = require('../main.js');

const device = (id, extra) => ({
    id: `zigbee.0.${id}`,
    label: `Lamp (${id})`,
    modelID: 'TS0601',
    interviewState: 'SUCCESSFUL',
    supported: true,
    ...extra,
});

describe('healthFindings', () => {
    it('reports nothing while all is well', () => {
        assert.deepStrictEqual(healthFindings({}), []);
        assert.deepStrictEqual(healthFindings({ devices: [device('00158d0001')], converterErrors: [] }), []);
        // a device in an interview has no definition yet
        assert.deepStrictEqual(
            healthFindings({ devices: [device('00158d0001', { interviewState: 'IN_PROGRESS', supported: false })] }),
            []
        );
    });

    it('reports broken external converters, failed interviews and unsupported devices, errors first', () => {
        const findings = healthFindings({
            devices: [
                device('00158d0001', { supported: false }),
                device('00158d0002', { interviewState: 'FAILED', supported: false }),
                device('00158d0003'),
            ],
            converterErrors: [
                { file: 'missing.js', kind: 'notFound' },
                { file: 'converters/broken.js', kind: 'error', error: 'x is not defined' },
            ],
        });
        assert.deepStrictEqual(
            findings.map(f => [f.check, f.severity, f.lens, f.subject]),
            [
                ['externalConverterBroken', 'error', 'config', 'missing.js'],
                ['externalConverterBroken', 'error', 'config', 'converters/broken.js'],
                ['interviewFailed', 'warning', 'devices', 'zigbee.0.00158d0002'],
                ['unsupportedDevice', 'info', 'devices', 'zigbee.0.00158d0001'],
            ]
        );
        assert.strictEqual(findings[1].message.en, 'The code of the external converter converters/broken.js does not run: x is not defined');
        assert.strictEqual(
            findings[3].message.de,
            'Lamp (00158d0001) wird nicht unterstützt: zigbee-herdsman-converters hat keine Definition für das Zigbee-Modell TS0601. Ein externer Konverter kann eine hinzufügen'
        );

        // every text in every language
        for (const finding of findings) {
            for (const texts of [finding.title, finding.message]) {
                assert.strictEqual(Object.keys(texts).length, 11);
                assert.ok(Object.values(texts).every(text => text && !text.includes('%s')));
            }
        }
    });

    it('reports at most 20 findings', () => {
        const devices = [];
        for (let i = 10; i < 40; i++) devices.push(device(`00158d00${i}`, { interviewState: 'FAILED' }));
        assert.strictEqual(healthFindings({ devices }).length, 20);
    });
});

describe('getHealth of the adapter', () => {
    const zbDevice = (ieeeAddr, modelID, interviewState) => ({ ieeeAddr, modelID, interviewState, endpoints: [], type: 'EndDevice' });

    it('answers from the zigbee database: unknown models and failed interviews, not the disabled devices', async () => {
        const adapter = factory({});
        adapter.zbController = {
            herdsmanStarted: true,
            disabledDevices: new Set(['0x00158d0000000004']),
            getClientIterator: () =>
                [
                    zbDevice('0x00158d0000000001', 'lumi.sensor_magnet', 'SUCCESSFUL'),
                    zbDevice('0x00158d0000000002', 'NoSuchModel123', 'SUCCESSFUL'),
                    zbDevice('0x00158d0000000003', 'NoSuchModel123', 'FAILED'),
                    zbDevice('0x00158d0000000004', 'NoSuchModel123', 'FAILED'),
                ].values(),
        };
        adapter.externalConverterErrors = [{ file: 'missing.js', kind: 'notFound' }];

        const findings = await adapter.getHealthFindings();

        assert.deepStrictEqual(
            findings.map(f => [f.check, f.subject]),
            [
                ['externalConverterBroken', 'missing.js'],
                ['interviewFailed', 'zigbee.0.00158d0000000003'],
                ['unsupportedDevice', 'zigbee.0.00158d0000000002'],
            ]
        );
        assert.ok(findings[2].message.en.includes('NoSuchModel123'), findings[2].message.en);
    });

    it('reports no devices before the zigbee subsystem runs', async () => {
        const adapter = factory({});
        assert.deepStrictEqual(await adapter.getHealthFindings(), []);
    });
});
