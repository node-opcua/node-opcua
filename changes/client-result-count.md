**behaviour change** client: a session method (`read`, `write`, `browse`, `call`, ...) gives an error when a response does not have
one result per operation of the request. Before, the call did not settle, or it gave a short array.
(#2086)
