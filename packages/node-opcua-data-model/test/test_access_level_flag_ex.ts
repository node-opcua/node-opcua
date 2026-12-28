import { BinaryStream } from "node-opcua-binary-stream";

import {
    AccessLevelExFlag,
    accessLevelExFlagToString,
    decodeAccessLevelExFlag,
    encodeAccessLevelExFlag,
    makeAccessLevelExFlag,
    randomAccessLevelEx
} from "../dist/index.js";

describe("Testing AccessLevelExFlag", () => {
    it("should match the OPC 10000-3 Table 42 bit values (and Opc.Ua.Types.bsd)", () => {
        AccessLevelExFlag.None.should.eql(0);
        AccessLevelExFlag.CurrentRead.should.eql(0x01);
        AccessLevelExFlag.CurrentWrite.should.eql(0x02);
        AccessLevelExFlag.HistoryRead.should.eql(0x04);
        AccessLevelExFlag.HistoryWrite.should.eql(0x08);
        AccessLevelExFlag.SemanticChange.should.eql(0x10);
        AccessLevelExFlag.StatusWrite.should.eql(0x20);
        AccessLevelExFlag.TimestampWrite.should.eql(0x40);
        AccessLevelExFlag.NonatomicRead.should.eql(0x100);
        AccessLevelExFlag.NonatomicWrite.should.eql(0x200);
        AccessLevelExFlag.WriteFullArrayOnly.should.eql(0x400);
        AccessLevelExFlag.NoSubDataTypes.should.eql(0x800);
        AccessLevelExFlag.NonVolatile.should.eql(0x1000);
        AccessLevelExFlag.Constant.should.eql(0x2000);
    });

    it("should create a access level extended flags from a string", () => {
        makeAccessLevelExFlag(0).should.eql(AccessLevelExFlag.None);
        makeAccessLevelExFlag("").should.eql(AccessLevelExFlag.None);

        makeAccessLevelExFlag("CurrentRead").should.equal(0x01);
        makeAccessLevelExFlag("CurrentWrite").should.equal(0x02);
        makeAccessLevelExFlag("CurrentRead | CurrentWrite").should.equal(0x03);
        makeAccessLevelExFlag("CurrentWrite | CurrentRead").should.equal(0x03);

        makeAccessLevelExFlag("CurrentWrite | CurrentRead | NonatomicRead").should.equal(
            AccessLevelExFlag.CurrentRead + AccessLevelExFlag.CurrentWrite + AccessLevelExFlag.NonatomicRead
        );
        makeAccessLevelExFlag("NonatomicWrite | WriteFullArrayOnly | NonatomicRead").should.equal(
            AccessLevelExFlag.NonatomicWrite + AccessLevelExFlag.WriteFullArrayOnly + AccessLevelExFlag.NonatomicRead
        );

        makeAccessLevelExFlag("NoSubDataTypes").should.equal(AccessLevelExFlag.NoSubDataTypes);
        makeAccessLevelExFlag("WriteFullArrayOnly").should.equal(AccessLevelExFlag.WriteFullArrayOnly);

        AccessLevelExFlag[0x1].should.eql("CurrentRead");
        AccessLevelExFlag[0x2].should.eql("CurrentWrite");
        AccessLevelExFlag[0x100].should.eql("NonatomicRead");
        AccessLevelExFlag[0x200].should.eql("NonatomicWrite");

        makeAccessLevelExFlag(makeAccessLevelExFlag("CurrentRead")).should.equal(0x01);
        makeAccessLevelExFlag(makeAccessLevelExFlag("NoSubDataTypes")).should.equal(AccessLevelExFlag.NoSubDataTypes);
    });

    it("should provide a easy way to check if a flag is set or not", () => {
        const accessLevel = makeAccessLevelExFlag("CurrentWrite | CurrentRead");
        (accessLevel & AccessLevelExFlag.CurrentWrite).should.be.eql(AccessLevelExFlag.CurrentWrite);
        (accessLevel & AccessLevelExFlag.CurrentRead).should.be.eql(AccessLevelExFlag.CurrentRead);
        (accessLevel & AccessLevelExFlag.HistoryRead).should.be.eql(0);
    });

    it("accessLevelExFlagToString", () => {
        accessLevelExFlagToString(AccessLevelExFlag.HistoryRead).should.eql("HistoryRead");
        accessLevelExFlagToString(AccessLevelExFlag.HistoryRead | AccessLevelExFlag.CurrentRead).should.eql(
            "CurrentRead | HistoryRead"
        );
        accessLevelExFlagToString(0x3f | AccessLevelExFlag.TimestampWrite).should.eql(
            "CurrentRead | CurrentWrite | StatusWrite | TimestampWrite | HistoryRead | HistoryWrite | SemanticChange"
        );
        // 0 is the empty bitmask, not a declared enum member - see the sibling test
        accessLevelExFlagToString(0 as AccessLevelExFlag).should.eql("None");
        accessLevelExFlagToString(AccessLevelExFlag.WriteFullArrayOnly).should.eql("WriteFullArrayOnly");
        accessLevelExFlagToString(
            AccessLevelExFlag.NoSubDataTypes | AccessLevelExFlag.NonatomicWrite | AccessLevelExFlag.NonatomicRead
        ).should.eql("NonatomicRead | NonatomicWrite | NoSubDataTypes");
    });
    it("randomAccessLevel", () => {
        const flag = randomAccessLevelEx();
        const str = accessLevelExFlagToString(flag);
        const checked = makeAccessLevelExFlag(str);
        checked.should.eql(flag);
    });

    it("encode/decode", () => {
        const stream = new BinaryStream();
        const flag = randomAccessLevelEx();

        encodeAccessLevelExFlag(flag, stream);

        stream.rewind();
        const verify = decodeAccessLevelExFlag(stream);
        verify.should.eql(flag);
    });
});
