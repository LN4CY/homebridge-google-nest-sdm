import {Camera} from "./Camera";
import * as Events from "./Events";
import _ from "lodash";
import {ThreadStateType} from "./Events";

export class Doorbell extends Camera {

    getDisplayName(): string {
        return this.displayName ? this.displayName + ' Doorbell' : 'Unknown';
    }

    onRing: (() => void) | undefined;

    event(event: Events.ResourceEventEvent) {
        super.event(event);
        if (this.isEventStale(event)) return;

        _.forEach(event.resourceUpdate.events, (value, key) => {
            switch (key) {
                case Events.Constants.DoorbellChime:
                    if (event.eventThreadState && event.eventThreadState != ThreadStateType.STARTED)
                        return;

                    if (this.onRing)
                        this.onRing();

                    {
                        const eventId = (value as Events.DoorbellChime | undefined)?.eventId || (event as unknown as {eventId?: string}).eventId;
                        this.getEventImage(eventId, new Date(event.timestamp))
                            .then(ok => {
                                if (!ok) this.captureStreamSnapshot();
                            })
                            .catch(() => this.captureStreamSnapshot());
                    }
                    break;
            }
        });
    }
}
