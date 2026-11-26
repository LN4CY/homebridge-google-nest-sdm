"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    Object.defineProperty(o, k2, { enumerable: true, get: function() { return m[k]; } });
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || function (mod) {
    if (mod && mod.__esModule) return mod;
    var result = {};
    if (mod != null) for (var k in mod) if (k !== "default" && Object.prototype.hasOwnProperty.call(mod, k)) __createBinding(result, mod, k);
    __setModuleDefault(result, mod);
    return result;
};
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.Camera = void 0;
const Device_1 = require("./Device");
const Events = __importStar(require("./Events"));
const Events_1 = require("./Events");
const Commands = __importStar(require("./Commands"));
const axios_1 = __importDefault(require("axios"));
const fs_1 = __importDefault(require("fs"));
const path_1 = __importDefault(require("path"));
const child_process_1 = require("child_process");
const lodash_1 = __importDefault(require("lodash"));
const Traits = __importStar(require("./Traits"));
const ApiError_1 = require("./ApiError");
class Camera extends Device_1.Device {
    constructor() {
        super(...arguments);
        this.image = null;
        this.lastStreamSnap = 0;
    }
    getDisplayName() {
        if (!this.displayName)
            return 'Unknown';
        if (this.displayName.toLowerCase().includes('camera') || this.displayName.toLowerCase().includes('doorbell')) {
            return this.displayName;
        }
        return this.displayName + ' Camera';
    }
    getSnapshotFilePath() {
        const deviceId = this.getName().split('/').pop();
        if (!deviceId)
            return null;
        const snapDir = this.config.snapshotDir || Camera.DEFAULT_SNAPSHOT_DIR;
        return path_1.default.join(snapDir, `${deviceId}.jpg`);
    }
    async getSnapshot() {
        try {
            const snapFile = this.getSnapshotFilePath();
            if (snapFile && fs_1.default.existsSync(snapFile)) {
                return await fs_1.default.promises.readFile(snapFile);
            }
        }
        catch (_a) {
            // Fall through to in-memory event image or placeholder logo
        }
        if (this.image)
            return this.image;
        //Nest cams do not have any method to get a current snapshot,
        //starting streams up just to retrieve one is slow and will cause
        //the SDM API to hit a rate limit of creating too many streams
        if ((await this.getVideoProtocol()) === Traits.ProtocolType.RTSP)
            return await fs_1.default.promises.readFile(path_1.default.join(__dirname, "..", "res", "nest-logo.jpg"));
        else
            return await fs_1.default.promises.readFile(path_1.default.join(__dirname, "..", "res", "google-logo.jpg"));
    }
    getResolutions() {
        return [
            [320, 180, 30],
            [320, 240, 15],
            [320, 240, 30],
            [480, 270, 30],
            [480, 360, 30],
            [640, 360, 30],
            [640, 480, 30],
            [1280, 720, 30],
            [1280, 960, 30],
            [1920, 1080, 30],
            [1600, 1200, 30]
        ];
    }
    async captureStreamSnapshot() {
        var _a;
        const now = Date.now();
        if (this.lastStreamSnap && (now - this.lastStreamSnap < 30000)) {
            return;
        }
        this.lastStreamSnap = now;
        const snapFile = this.getSnapshotFilePath();
        if (!snapFile)
            return;
        try {
            const { getStreamer } = require('../NestStreamer');
            const streamer = await getStreamer(this.log, this, this.config);
            const stream = await streamer.initialize();
            if (!stream)
                return;
            const tempFile = `${snapFile}.tmp.jpg`;
            const pathToFfmpeg = this.config.ffmpegPath || Camera.DEFAULT_FFMPEG_PATH;
            const args = stream.args.split(/\s+/).concat(['-frames:v', '1', '-q:v', '2', '-y', tempFile]);
            const proc = (0, child_process_1.spawn)(pathToFfmpeg, args, { stdio: ['pipe', 'pipe', 'pipe'] });
            if (stream.stdin && proc.stdin) {
                proc.stdin.write(stream.stdin);
                proc.stdin.end();
            }
            let cleaned = false;
            const cleanup = async (success) => {
                if (cleaned)
                    return;
                cleaned = true;
                try {
                    proc.kill('SIGKILL');
                }
                catch ( /* ignore */_a) { /* ignore */ }
                try {
                    streamer.teardown();
                }
                catch ( /* ignore */_b) { /* ignore */ }
                if (success && fs_1.default.existsSync(tempFile)) {
                    fs_1.default.renameSync(tempFile, snapFile);
                    fs_1.default.chmodSync(snapFile, 0o666);
                    this.image = await fs_1.default.promises.readFile(snapFile);
                    this.log.info(`[SUCCESS] Captured event live snapshot for ${this.getDisplayName()} (${this.image.length} bytes)`);
                }
                else {
                    try {
                        if (fs_1.default.existsSync(tempFile))
                            fs_1.default.unlinkSync(tempFile);
                    }
                    catch ( /* ignore */_c) { /* ignore */ }
                }
            };
            proc.on('exit', code => cleanup(code === 0 && fs_1.default.existsSync(tempFile)));
            setTimeout(() => cleanup(false), 12000);
        }
        catch (error) {
            this.log.debug(`captureStreamSnapshot error: ${(_a = error === null || error === void 0 ? void 0 : error.message) !== null && _a !== void 0 ? _a : error}`, this.getDisplayName());
        }
    }
    async getEventImage(eventId, date) {
        if (!eventId)
            return false;
        const dateDiff = (Date.now() - date.getTime()) / 1000;
        if (dateDiff > Camera.MAX_EVENT_AGE_SECONDS) {
            this.log.debug(`Camera event image is too old (${dateDiff} sec), ignoring.`, this.getDisplayName());
            return false;
        }
        try {
            this.log.info(`Requesting event image for ${this.getDisplayName()} (eventId: ${eventId})...`);
            const generateResponse = await this.executeCommand(Commands.Constants.CameraEventImage_GenerateImage, {
                eventId: eventId
            });
            if (!generateResponse || !generateResponse.url)
                return false;
            const imageResponse = await axios_1.default.get(generateResponse.url, {
                headers: {
                    'Authorization': 'Basic ' + generateResponse.token
                },
                responseType: 'text',
                responseEncoding: 'base64'
            });
            this.image = Buffer.from(imageResponse.data, 'base64');
            const snapFile = this.getSnapshotFilePath();
            if (snapFile) {
                await fs_1.default.promises.writeFile(snapFile, this.image);
                await fs_1.default.promises.chmod(snapFile, 0o666);
            }
            this.log.info(`[SUCCESS] Saved new event snapshot for ${this.getDisplayName()} (${this.image.length} bytes)`);
            return true;
        }
        catch (error) {
            this.log.warn(`Could not execute event image GET request for ${this.getDisplayName()}: ${(0, ApiError_1.describeApiError)(error)}`);
            return false;
        }
    }
    async getCameraLiveStream() {
        return await this.getTrait(Traits.Constants.CameraLiveStream);
    }
    async getVideoProtocol() {
        var _a;
        if ((_a = (await this.getCameraLiveStream())) === null || _a === void 0 ? void 0 : _a.supportedProtocols.includes(Traits.ProtocolType.WEB_RTC)) {
            return Traits.ProtocolType.WEB_RTC;
        }
        else {
            return Traits.ProtocolType.RTSP;
        }
    }
    async generateStream(params) {
        if ((await this.getVideoProtocol()) === Traits.ProtocolType.WEB_RTC) {
            if (!params)
                throw new Error('Must specify params for WebRTC streams.');
            return this.executeCommand(Commands.Constants.CameraLiveStream_GenerateWebRtcStream, {
                offerSdp: params
            });
        }
        else {
            return this.executeCommand(Commands.Constants.CameraLiveStream_GenerateRtspStream);
        }
    }
    async stopStream(id) {
        if ((await this.getVideoProtocol()) === Traits.ProtocolType.WEB_RTC) {
            await this.executeCommand(Commands.Constants.CameraLiveStream_StopWebRtcStream, {
                mediaSessionId: id
            });
        }
        else {
            await this.executeCommand(Commands.Constants.CameraLiveStream_StopRtspStream, {
                streamExtensionToken: id
            });
        }
    }
    isEventStale(event) {
        const ageSeconds = (Date.now() - new Date(event.timestamp).getTime()) / 1000;
        // Both a missing timestamp and an unparseable one land here: new Date(undefined)
        // and new Date('nonsense') each yield NaN from getTime(). Fail OPEN in that case
        // — treat the event as fresh and let it through. A malformed or absent timestamp
        // must never be able to silently swallow real motion or a doorbell ring; the cost
        // of being wrong that way is a missed alert, versus a duplicate one the other way.
        if (Number.isNaN(ageSeconds))
            return false;
        if (ageSeconds > Camera.MAX_EVENT_AGE_SECONDS) {
            this.log.debug(`Camera event is too old (${ageSeconds} sec), ignoring.`, this.getDisplayName());
            return true;
        }
        return false;
    }
    event(event) {
        super.event(event);
        if (this.isEventStale(event))
            return;
        lodash_1.default.forEach(event.resourceUpdate.events, (value, key) => {
            var _a;
            switch (key) {
                case Events.Constants.CameraMotion:
                case Events.Constants.CameraPerson:
                    if (event.eventThreadState && event.eventThreadState != Events_1.ThreadStateType.STARTED)
                        return;
                    if (this.onMotion)
                        this.onMotion();
                    {
                        const eventId = ((_a = value) === null || _a === void 0 ? void 0 : _a.eventId) || event.eventId;
                        this.getEventImage(eventId, new Date(event.timestamp))
                            .then(ok => {
                            if (!ok)
                                this.captureStreamSnapshot();
                        })
                            .catch(() => this.captureStreamSnapshot());
                    }
                    break;
                case Events.Constants.CameraSound:
                    if (event.eventThreadState && event.eventThreadState != Events_1.ThreadStateType.STARTED)
                        return;
                    this.getVideoProtocol()
                        .then(protocol => {
                        if (protocol === Traits.ProtocolType.RTSP) {
                            this.getEventImage(value.eventId, new Date(event.timestamp));
                        }
                    });
                    break;
            }
        });
    }
}
exports.Camera = Camera;
Camera.MAX_EVENT_AGE_SECONDS = 30;
Camera.DEFAULT_SNAPSHOT_DIR = '/var/lib/homebridge/nest-snapshots';
Camera.DEFAULT_FFMPEG_PATH = '/usr/local/bin/ffmpeg';
//# sourceMappingURL=Camera.js.map