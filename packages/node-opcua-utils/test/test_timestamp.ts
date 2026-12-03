import should from "should";
import sinon from "sinon";
import { timestamp } from "../dist/index.js";

describe("timestamp", () => {
    let clock: sinon.SinonFakeTimers;
    afterEach(() => {
        clock?.restore();
    });

    it("should format the current time as HH:MM:SS:mmm", () => {
        should(timestamp()).match(/^\d{2}:\d{2}:\d{2}:\d{3}$/);
    });

    it("should use the UTC hours, minutes and seconds and the milliseconds of the date", () => {
        const date = new Date(Date.UTC(2026, 11, 3, 7, 5, 9, 42));
        clock = sinon.useFakeTimers(date);
        should(timestamp()).eql(`07:05:09:${String(date.getMilliseconds()).padStart(3, "0")}`);
        should(timestamp()).eql("07:05:09:042");
    });
});
