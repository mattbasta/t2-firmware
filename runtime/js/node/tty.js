// node:tty.
//
// A terminal is a stream with two extra facts about it: whether input arrives
// raw, and how big the window is. So ReadStream and WriteStream are net.Sockets
// over a TTY handle from runtime/src/net.c, plus those.

'use strict';

const net = require('net');

const binding = __native.net;

function isatty(fd) {
    return Number.isInteger(fd) && fd >= 0 && fd <= 2147483647 && binding.guess(fd) === 'tty';
}

function requireTerminal(fd) {
    if (!Number.isInteger(fd) || fd < 0) {
        const err = new RangeError(`The value of "fd" is out of range. It must be a non-negative integer. Received ${fd}`);

        err.code = 'ERR_INVALID_FD';

        throw err;
    }

    if (!isatty(fd)) {
        const err = new Error('TTY initialization failed');

        err.code = 'ERR_TTY_INIT_FAILED';

        throw err;
    }
}

class ReadStream extends net.Socket {
    constructor(fd, options) {
        requireTerminal(fd);

        // manualStart: a terminal that is being read holds the process open, so
        // do not read until something asks.
        super({ ...options, handle: binding.tty(fd), writable: false, manualStart: true });

        this.fd = fd;
        this.isRaw = false;
        this.isTTY = true;
    }

    setRawMode(mode) {
        const raw = Boolean(mode);

        if (this._handle) {
            this._handle.setRawMode(raw);
        }

        this.isRaw = raw;

        return this;
    }
}

const ESC = '\u001b[';

class WriteStream extends net.Socket {
    constructor(fd) {
        requireTerminal(fd);

        super({ handle: binding.tty(fd), readable: false });

        this.fd = fd;
        this.isTTY = true;

        const size = this._handle.windowSize();

        if (size) {
            [this.columns, this.rows] = size;
        }

        // The kernel says the window changed with SIGWINCH.
        const onResize = () => this._refreshSize();

        process.on('SIGWINCH', onResize);
        this.once('close', () => process.removeListener('SIGWINCH', onResize));
    }

    getWindowSize() {
        return [this.columns, this.rows];
    }

    // Re-read the window size; emits 'resize' if it changed.
    _refreshSize() {
        const size = this._handle?.windowSize();

        if (size && (size[0] !== this.columns || size[1] !== this.rows)) {
            [this.columns, this.rows] = size;
            this.emit('resize');
        }
    }

    // The board's consoles are plain: claim 16 colors unless told otherwise,
    // and none when the environment says not to.
    getColorDepth(env = process.env) {
        if (env.NO_COLOR !== undefined || env.TERM === 'dumb') {
            return 1;
        }

        if (env.COLORTERM === 'truecolor' || env.COLORTERM === '24bit') {
            return 24;
        }

        if (/-256(color)?$/i.test(env.TERM ?? '')) {
            return 8;
        }

        return 4;
    }

    hasColors(count = 16, env) {
        if (typeof count === 'object' && count !== null) {
            env = count;
            count = 16;
        }

        return count <= 2 ** this.getColorDepth(env);
    }

    cursorTo(x, y, callback) {
        if (typeof y === 'function') {
            callback = y;
            y = undefined;
        }

        return this.write(typeof y === 'number' ? `${ESC}${y + 1};${x + 1}H` : `${ESC}${x + 1}G`, callback);
    }

    moveCursor(dx, dy, callback) {
        let data = '';

        if (dx < 0) {
            data += `${ESC}${-dx}D`;
        } else if (dx > 0) {
            data += `${ESC}${dx}C`;
        }

        if (dy < 0) {
            data += `${ESC}${-dy}A`;
        } else if (dy > 0) {
            data += `${ESC}${dy}B`;
        }

        return this.write(data, callback);
    }

    clearLine(dir, callback) {
        if (typeof dir === 'function') {
            callback = dir;
            dir = 0;
        }

        return this.write(dir < 0 ? `${ESC}1K` : dir > 0 ? `${ESC}0K` : `${ESC}2K`, callback);
    }

    clearScreenDown(callback) {
        return this.write(`${ESC}0J`, callback);
    }
}

module.exports = { isatty, ReadStream, WriteStream };
