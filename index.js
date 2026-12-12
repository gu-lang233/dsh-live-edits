/**
 * Host half of the dsh-live-edits bundle.
 *
 * The whole feature runs in the Client: the dock subscribes to the Session
 * event window and renders live tool-call arguments. Nothing is registered on
 * the Host, so this module only has to exist for the bundle to resolve.
 */
export function apply() {}
