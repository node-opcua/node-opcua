
import { OPCUAServer, DataType } from "node-opcua";


async function main2() {

    const server = new OPCUAServer({
        port: 4334,
        resourcePath: "/UA/MyLittleServer",
    });

    await server.initialize();

    const addressSpace = server.engine.addressSpace;
    const namespace = addressSpace.getOwnNamespace();


    //PipeFolderType
    const pipeFolderType = namespace.addObjectType({
        browseName: "PipeFolderType",
        subtypeOf: 'FolderType'
    });
    console.log("A");


    const propertyType = addressSpace.findNode('ns=0;i=68')

    namespace.addVariable({
        browseName: "size",
        organizedBy: pipeFolderType,
        typeDefinition: propertyType,
        dataType: DataType.String,
        modellingRule: 'Mandatory',
    })
    console.log("B");

    namespace.addVariable({
        browseName: "valve",
        organizedBy: pipeFolderType,
        typeDefinition: 'BaseDataVariableType',
        dataType: DataType.Boolean,
        modellingRule: 'Mandatory',
    })
    console.log("B");

    //BoilerType
    const boilerType = namespace.addObjectType({
        browseName: "BoilerType",
    })

    pipeFolderType.instantiate({
        browseName: "inputPipe",
        modellingRule: 'Mandatory',
        organizedBy: boilerType,
    })
    console.log("C");
    pipeFolderType.instantiate({
        browseName: "outputPipe",
        modellingRule: 'Mandatory',
        organizedBy: boilerType,
    })
    console.log("D");

    const objectFolder = namespace.addFolder("ObjectsFolder", { //Folder
        browseName: "Devices"
    });
    console.log("E");

    boilerType.instantiate({
         browseName: "MyBoiler",
         organizedBy: objectFolder,
    });
    console.log("F");


    await server.start();
    console.log("s", server.getEndpointUrl());
}
main2();


