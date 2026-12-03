import type { ISessionContext } from "node-opcua-address-space-base";
import { make_errorLog, make_warningLog } from "node-opcua-debug";
import { type StatusCode, StatusCodes } from "node-opcua-status-code";
import type { PushCertificateManagerInternalContext } from "./internal_context.js";

const errorLog = make_errorLog("ServerConfiguration");
const warningLog = make_warningLog("ServerConfiguration");

// Helper: Flush action queue
async function flushActionQueue(serverImpl: PushCertificateManagerInternalContext): Promise<void> {
    while (serverImpl.actionQueue.length) {
        const first = serverImpl.actionQueue.pop();
        await first?.();
    }
}

export async function executeApplyChanges(
    serverImpl: PushCertificateManagerInternalContext,
    sessionContext?: ISessionContext
): Promise<StatusCode> {
    // ApplyChanges is used to tell the Server to apply any security changes.
    // This Method should only be called if a previous call to a Method that changed the
    // configuration returns applyChangesRequired=true.

    if (serverImpl.operationInProgress) {
        return StatusCodes.BadTooManyOperations;
    }

    // Check if there are any pending tasks
    if (serverImpl.fileTransactionManager.pendingTasksCount === 0 && serverImpl.actionQueue.length === 0) {
        // If ApplyChanges is called and there is no active transaction then return Bad_NothingToDo
        return StatusCodes.BadNothingToDo;
    }

    serverImpl.operationInProgress = true;
    try {
        try {
            serverImpl.emit("CertificateAboutToChange", serverImpl.actionQueue);
        } catch (err) {
            errorLog("Event listener error:", (err as Error).message);
        }
        await flushActionQueue(serverImpl);

        // read before applyFileOps: its cleanup tasks clear the state of the transaction
        const changedSlots = [...serverImpl.changedSlots.entries()];
        try {
            await serverImpl.fileTransactionManager.applyFileOps();
        } catch (err) {
            await serverImpl.fileTransactionManager.abortTransaction();
            warningLog("err ", (err as Error).message);
            return StatusCodes.BadInternalError;
        }
        // a slot whose key file changed reads it again at its next use
        for (const [, slot] of changedSlots) {
            slot.forgetPrivateKey();
        }
        try {
            serverImpl.emit("CertificateChanged", serverImpl.actionQueue);
            if (changedSlots.length > 0) {
                serverImpl.emit(
                    "AdditionalCertificatesChanged",
                    serverImpl.actionQueue,
                    changedSlots.map(([slotName]) => slotName)
                );
            }
        } catch (err) {
            errorLog("Event listener error:", (err as Error).message);
        }
        await flushActionQueue(serverImpl);

        // Dispose and clear the temporary certificate managers after applying changes
        await serverImpl.clearTransactionTargets();

        try {
            serverImpl.emit("applyChangesCompleted", sessionContext);
        } catch (err) {
            errorLog("Event listener error:", (err as Error).message);
        }
        return StatusCodes.Good;
    } finally {
        serverImpl.operationInProgress = false;
    }
}
