'use strict';

const fs = require('node:fs');
const basePlugin = require('./pluginBase');
const { commandCheck } = require('./utils');

class SerialList extends basePlugin{
    constructor(adapter) {
        super(adapter, `SerialList`);
        // untracked: stop() after a coordinator disconnect must not remove it, start() does not register it again
        this.registerHandler(adapter, 'message', obj => this.onMessage(obj), true);
    }

    /**
     * @param {ioBroker.Message} obj
     */
    onMessage(obj) {
        if (commandCheck(obj)) {
            switch (obj.command) {
                case 'listUart':
                {
                    const candidates = [];
                    if (obj.callback) {
                        require('fs').readdir('/dev/serial/by-id', (err, files) => {
                            if (!err) {
                                for (const item of files)
                                    candidates.push({comName: `/dev/serial/by-id/${item}`});
                            }
                            const shortNames = [];
                            for (const candidate of candidates) {
                                fs.readlink(candidate.comName, (err, target) => {
                                    if (!err) {
                                        shortNames.push({comName: target})
                                    }
                                });
                            }
                            this.adapter.sendTo(obj.from, obj.command, candidates.reverse(), obj.callback);
                        })
                    }
                    break;
                }
            }
        }
    }
}

module.exports = SerialList;
