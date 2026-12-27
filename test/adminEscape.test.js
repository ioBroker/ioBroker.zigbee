'use strict';

// The admin tab builds its cards as HTML strings, names and values with special characters are shown as text. Loads the real admin/admin.js with a stubbed jQuery and checks the strings.
// Run:  node --test test/adminEscape.test.js

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const MARKUP = '<b title="x">name</b>\'';

/** An object which answers every property and every call with itself, in place of jQuery, Materialize, ... */
function anything() {
    const proxy = new Proxy(function () {}, {
        get: (_target, key) => (key === Symbol.toPrimitive ? () => '' : proxy),
        apply: () => proxy,
        construct: () => proxy,
    });
    return proxy;
}

function loadAdmin() {
    const context = {
        console: { log() {}, warn() {}, error() {} },
        setTimeout() {}, setInterval() {}, clearTimeout() {}, clearInterval() {},
        systemLang: 'en', instance: 0, namespace: 'zigbee.0', _: text => text, translateWord: text => text,
    };
    for (const name of ['$', 'jQuery', 'Materialize', 'M', 'document', 'socket', 'vis', 'moment', 'Shuffle', 'location', 'navigator']) {
        context[name] = anything();
    }
    context.window = context;
    vm.createContext(context);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../admin/admin.js'), 'utf8'), context);
    return context;
}

/** Special characters are shown as they are. */
function assertText(html, what) {
    assert.ok(html.includes('&lt;b title='), `${what}: the text is missing`);
    assert.ok(!html.includes('<b title='), `${what}: the text is shown as a tag`);
    assert.ok(!html.includes('title="x"'), `${what}: the text is shown as an attribute`);
}

const statesDef = () => [
    { id: 'zigbee.0.0011223344556677.text', name: MARKUP, role: 'text', type: 'string', val: MARKUP, write: false },
    { id: 'zigbee.0.0011223344556677.mode', name: 'mode', role: 'state', type: 'string', val: 'a', write: true, states: { a: 1, [MARKUP]: 2 } },
];
const device = () => ({
    _id: 'zigbee.0.0011223344556677',
    common: { name: MARKUP, type: MARKUP, icon: MARKUP },
    rooms: [MARKUP],
    groupNames: MARKUP,
    statesDef: statesDef(),
    info: {
        device: { nwk: 1, ieee: '0x0011223344556677', type: 'Router', interviewstate: 'SUCCESSFUL', modelID: MARKUP, manufacturerName: MARKUP },
        mapped: { model: MARKUP, description: MARKUP },
        endpoints: [{ ID: 1, input_clusters: [], output_clusters: [] }],
    },
});

describe('admin tab: what devices send is shown as text', () => {
    const admin = loadAdmin();

    it('card of a device', () => assertText(admin.getCard(device()).join(''), 'card'));
    it('card of a group', () => {
        const group = { ...device(), _id: 'zigbee.0.group_1', memberinfo: [{ device: MARKUP, epid: 1, ieee: '0x0011223344556677' }] };
        assertText(admin.getGroupCard(group).join(''), 'group');
    });
    it('card of a model', () => {
        const model = { model: { model: MARKUP, icon: MARKUP }, setOptions: { icon: MARKUP, options: { [MARKUP]: MARKUP } }, devices: [device()] };
        assertText(admin.getModelCard('m_0', model).join(''), 'model');
    });
    it('device information, with the link to the model', () => {
        const html = admin.genDevInfo(device());
        assertText(html, 'info');
        assert.ok(html.includes('<a href="https://www.zigbee2mqtt.io/devices/'), 'the link to the model is missing');
    });
    it('debug messages', () => {
        const messages = [{ dataID: 1, payload: { a: MARKUP }, flags: [MARKUP], errors: [MARKUP], states: [{ id: MARKUP, value: MARKUP, payload: MARKUP, ep: MARKUP }] }];
        assertText(admin.HtmlFromInDebugMessages(messages, 'dev', false).html, 'in');
        assertText(admin.HtmlFromOutDebugMessages(messages, 'dev', false).html, 'out');
    });
});
