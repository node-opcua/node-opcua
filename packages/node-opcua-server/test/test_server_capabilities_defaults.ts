import should from "should";
import { ServerCapabilities } from "../source/index.js";

describe("ServerCapabilities continuation point defaults", () => {
    it("should advertise a finite number of browse and history continuation points by default", () => {
        const capabilities = new ServerCapabilities({});
        should(capabilities.maxBrowseContinuationPoints).be.greaterThan(0);
        should(capabilities.maxHistoryContinuationPoints).be.greaterThan(0);
    });

    it("should use the values given in the options", () => {
        const capabilities = new ServerCapabilities({ maxBrowseContinuationPoints: 7, maxHistoryContinuationPoints: 9 });
        should(capabilities.maxBrowseContinuationPoints).eql(7);
        should(capabilities.maxHistoryContinuationPoints).eql(9);
    });

    it("should keep an explicit 0 (no restriction)", () => {
        const capabilities = new ServerCapabilities({ maxBrowseContinuationPoints: 0, maxHistoryContinuationPoints: 0 });
        should(capabilities.maxBrowseContinuationPoints).eql(0);
        should(capabilities.maxHistoryContinuationPoints).eql(0);
    });
});
