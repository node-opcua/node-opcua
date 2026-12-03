/*!
 * The MIT License (MIT)
 * Copyright (c) 2022-2025  Sterfive SAS - 833264583 RCS ORLEANS - France  (https://www.sterfive.com)
 * Copyright (c) 2014-2022 Etienne Rossignon
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy of
 * this software and associated documentation files (the "Software"), to deal in
 * the Software without restriction, including without limitation the rights to
 * use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
 * the Software, and to permit persons to whom the Software is furnished to do so,
 * subject to the following conditions:
 *
 *   The above copyright notice and this permission notice shall be included in all
 *   copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
 * FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
 * COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER
 * IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
 * CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
 */
/**
 * @module node-opcua-server
 */

// A server is the thing that loads nodesets, so it is the thing that should be able to read the
// ones the standard defines. Importing this registers the JSON NodeSet of OPC 10000-6 Annex I
// with the address-space loader; there is nothing to call, and nothing here names it again.
//
// Do not "clean up" this import because it looks unused. Removing it does not fail a build or a
// type check -- it silently drops .jsonl support, and a document that used to load starts coming
// back as an XML parse error.
import "node-opcua-uanodeset-json";

export * from "./audit_event_permissions.js";
export * from "./base_server.js";
export * from "./compact_backend.js";
export {
    FrontThreadEngine,
    type FrontThreadEngineOptions,
    type FrontThreadsStartOptions
} from "./front_threads/front_thread_engine.js";
export * from "./helper.js";
export * from "./invalidate_server_certificate_cache.js";
export * from "./is_self_signed_certificate.js";
export * from "./monitored_item.js";
export * from "./opcua_server.js";
export * from "./pubsub_key_service.js";
export * from "./register_server_manager.js";
export * from "./register_server_manager_mdns_only.js";
export * from "./reverse_connect_manager.js";
export * from "./server_capabilities.js";
export * from "./server_capability_tools.js";
export * from "./server_end_point.js";
export * from "./server_engine.js";
export type * from "./server_engine_interface.js";
export * from "./server_publish_engine.js";
export * from "./server_session.js";
export * from "./server_subscription.js";
export * from "./user_manager.js";
