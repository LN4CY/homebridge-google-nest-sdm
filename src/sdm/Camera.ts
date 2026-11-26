import {Device} from './Device';
import * as Responses from './Responses';
import {GenerateRtspStream, GenerateWebRtcStream} from './Responses';
import * as Events from './Events';
import {ResourceEventEvent, ThreadStateType} from './Events';
import * as Commands from './Commands';
import {CameraLiveStream_GenerateWebRtcStream} from './Commands';
import axios from 'axios';
import fs from "fs";
import path from "path";
import {spawn} from "child_process";
import _ from "lodash";
import * as Traits from "./Traits";
import {describeApiError} from "./ApiError";
import {Config} from "../Config";

export class Camera extends Device {

    protected static readonly MAX_EVENT_AGE_SECONDS = 30;
    private static readonly DEFAULT_SNAPSHOT_DIR = '/var/lib/homebridge/nest-snapshots';
    private static readonly DEFAULT_FFMPEG_PATH = '/usr/local/bin/ffmpeg';

    protected image: Buffer | null = null;
    private lastStreamSnap = 0;

    getDisplayName(): string {
        if (!this.displayName) return 'Unknown';
        if (this.displayName.toLowerCase().includes('camera') || this.displayName.toLowerCase().includes('doorbell')) {
            return this.displayName;
        }
        return this.displayName + ' Camera';
    }

    onMotion: (() => void) | undefined;

    private getSnapshotFilePath(): string | null {
        const deviceId = this.getName().split('/').pop();
        if (!deviceId) return null;
        const snapDir = this.config.snapshotDir || Camera.DEFAULT_SNAPSHOT_DIR;
        return path.join(snapDir, `${deviceId}.jpg`);
    }

    async getSnapshot(): Promise<Buffer | undefined> {
        try {
            const snapFile = this.getSnapshotFilePath();
            if (snapFile && fs.existsSync(snapFile)) {
                return await fs.promises.readFile(snapFile);
            }
        } catch {
            // Fall through to in-memory event image or placeholder logo
        }

        if (this.image) return this.image;

        //Nest cams do not have any method to get a current snapshot,
        //starting streams up just to retrieve one is slow and will cause
        //the SDM API to hit a rate limit of creating too many streams
        if ((await this.getVideoProtocol()) === Traits.ProtocolType.RTSP)
            return await fs.promises.readFile(path.join(__dirname, "..", "res", "nest-logo.jpg"));
        else
            return await fs.promises.readFile(path.join(__dirname, "..", "res", "google-logo.jpg"));
    }

    getResolutions(): [number, number, number][] {
        return [
            [320, 180, 30],
            [320, 240, 15], // Apple Watch requires this configuration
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

    async captureStreamSnapshot(): Promise<void> {
        const now = Date.now();
        if (this.lastStreamSnap && (now - this.lastStreamSnap < 30000)) {
            return;
        }
        this.lastStreamSnap = now;

        const snapFile = this.getSnapshotFilePath();
        if (!snapFile) return;

        try {
            const {getStreamer} = require('../NestStreamer') as typeof import('../NestStreamer');
            const streamer = await getStreamer(this.log, this, this.config as Config);
            const stream = await streamer.initialize();
            if (!stream) return;

            const tempFile = `${snapFile}.tmp.jpg`;
            const pathToFfmpeg = this.config.ffmpegPath || Camera.DEFAULT_FFMPEG_PATH;
            const args = stream.args.split(/\s+/).concat(['-frames:v', '1', '-q:v', '2', '-y', tempFile]);
            const proc = spawn(pathToFfmpeg, args, {stdio: ['pipe', 'pipe', 'pipe']});

            if (stream.stdin && proc.stdin) {
                proc.stdin.write(stream.stdin);
                proc.stdin.end();
            }

            let cleaned = false;
            const cleanup = async (success: boolean) => {
                if (cleaned) return;
                cleaned = true;
                try { proc.kill('SIGKILL'); } catch { /* ignore */ }
                try { streamer.teardown(); } catch { /* ignore */ }
                if (success && fs.existsSync(tempFile)) {
                    fs.renameSync(tempFile, snapFile);
                    fs.chmodSync(snapFile, 0o666);
                    this.image = await fs.promises.readFile(snapFile);
                    this.log.info(`[SUCCESS] Captured event live snapshot for ${this.getDisplayName()} (${this.image.length} bytes)`);
                } else {
                    try {
                        if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile);
                    } catch { /* ignore */ }
                }
            };

            proc.on('exit', code => cleanup(code === 0 && fs.existsSync(tempFile)));
            setTimeout(() => cleanup(false), 12000);
        } catch (error: any) {
            this.log.debug(`captureStreamSnapshot error: ${error?.message ?? error}`, this.getDisplayName());
        }
    }

    async getEventImage(eventId: string | undefined, date: Date): Promise<boolean> {
        if (!eventId) return false;

        const dateDiff = (Date.now() - date.getTime())/1000;
        if (dateDiff > Camera.MAX_EVENT_AGE_SECONDS) {
            this.log.debug(`Camera event image is too old (${dateDiff} sec), ignoring.`, this.getDisplayName());
            return false;
        }

        try {
            this.log.info(`Requesting event image for ${this.getDisplayName()} (eventId: ${eventId})...`);
            const generateResponse = await this.executeCommand<Commands.CameraEventImage_GenerateImage, Responses.GenerateImage>(Commands.Constants.CameraEventImage_GenerateImage, {
                eventId: eventId
            });

            if (!generateResponse || !generateResponse.url) return false;

            const imageResponse = await axios.get(generateResponse.url, {
                headers: {
                    'Authorization': 'Basic ' + generateResponse.token
                },
                responseType: 'text',
                responseEncoding: 'base64'
            });
            this.image = Buffer.from(imageResponse.data, 'base64');
            const snapFile = this.getSnapshotFilePath();
            if (snapFile) {
                await fs.promises.writeFile(snapFile, this.image);
                await fs.promises.chmod(snapFile, 0o666);
            }
            this.log.info(`[SUCCESS] Saved new event snapshot for ${this.getDisplayName()} (${this.image.length} bytes)`);
            return true;
        } catch (error: any) {
            this.log.warn(`Could not execute event image GET request for ${this.getDisplayName()}: ${describeApiError(error)}`);
            return false;
        }
    }

    async getCameraLiveStream(): Promise<Traits.CameraLiveStream | null> {
        return await this.getTrait<Traits.CameraLiveStream>(Traits.Constants.CameraLiveStream);
    }

    async getVideoProtocol(): Promise<Traits.ProtocolType> {
        if ((await this.getCameraLiveStream())?.supportedProtocols.includes(Traits.ProtocolType.WEB_RTC)) {
            return Traits.ProtocolType.WEB_RTC;
        } else {
            return Traits.ProtocolType.RTSP;
        }
    }

    async generateStream(params?: string): Promise<GenerateRtspStream | GenerateWebRtcStream | undefined> {
        if ((await this.getVideoProtocol()) === Traits.ProtocolType.WEB_RTC) {
            if (!params)
                throw new Error('Must specify params for WebRTC streams.');
            return this.executeCommand<CameraLiveStream_GenerateWebRtcStream, GenerateWebRtcStream>(Commands.Constants.CameraLiveStream_GenerateWebRtcStream, {
                offerSdp: params
            })
        } else {
            return this.executeCommand<null, GenerateRtspStream>(Commands.Constants.CameraLiveStream_GenerateRtspStream)
        }
    }

    async stopStream(id: string): Promise<void> {
        if ((await this.getVideoProtocol()) === Traits.ProtocolType.WEB_RTC) {
            await this.executeCommand<Commands.CameraLiveStream_StopWebRtcStream, null>(Commands.Constants.CameraLiveStream_StopWebRtcStream, {
                mediaSessionId: id
            });
        } else {
            await this.executeCommand<Commands.CameraLiveStream_StopRtspStream, null>(Commands.Constants.CameraLiveStream_StopRtspStream, {
                streamExtensionToken: id
            });
        }
    }

    protected isEventStale(event: Events.Event): boolean {
        const ageSeconds = (Date.now() - new Date(event.timestamp).getTime())/1000;

        // Both a missing timestamp and an unparseable one land here: new Date(undefined)
        // and new Date('nonsense') each yield NaN from getTime(). Fail OPEN in that case
        // — treat the event as fresh and let it through. A malformed or absent timestamp
        // must never be able to silently swallow real motion or a doorbell ring; the cost
        // of being wrong that way is a missed alert, versus a duplicate one the other way.
        if (Number.isNaN(ageSeconds)) return false;

        if (ageSeconds > Camera.MAX_EVENT_AGE_SECONDS) {
            this.log.debug(`Camera event is too old (${ageSeconds} sec), ignoring.`, this.getDisplayName());
            return true;
        }

        return false;
    }

    event(event: ResourceEventEvent): void {
        super.event(event);
        if (this.isEventStale(event)) return;

        _.forEach(event.resourceUpdate.events, (value, key) => {
            switch (key) {
                case Events.Constants.CameraMotion:
                case Events.Constants.CameraPerson:

                    if (event.eventThreadState && event.eventThreadState != ThreadStateType.STARTED)
                        return;

                    if (this.onMotion)
                        this.onMotion();

                    {
                        const eventId = (value as Events.CameraMotion | undefined)?.eventId || (event as unknown as {eventId?: string}).eventId;
                        this.getEventImage(eventId, new Date(event.timestamp))
                            .then(ok => {
                                if (!ok) this.captureStreamSnapshot();
                            })
                            .catch(() => this.captureStreamSnapshot());
                    }
                    break;
                case Events.Constants.CameraSound:

                    if (event.eventThreadState && event.eventThreadState != ThreadStateType.STARTED)
                        return;

                    this.getVideoProtocol()
                        .then(protocol => {
                            if (protocol === Traits.ProtocolType.RTSP) {
                                this.getEventImage((value as Events.CameraSound).eventId, new Date(event.timestamp));
                            }
                        });
                    break;
            }
        });
    }
}
