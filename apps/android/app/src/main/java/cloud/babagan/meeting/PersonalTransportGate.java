package cloud.babagan.meeting;

import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.regex.Pattern;
import org.json.JSONObject;

/** Requests and verifier completions run on the owning document's UI thread. */
final class PersonalTransportGate {
    interface Sender { void send(JSONObject command) throws Exception; }
    interface Verifier { Runnable check(JSONObject body, Consumer<Boolean> completion); }
    private static final Pattern UUID = Pattern.compile("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}");
    private static final Pattern TICKET = Pattern.compile("[A-Za-z0-9_-]{43}");
    private final HashMap<String, Grant> grants = new HashMap<>();
    private final Sender sender;
    private final Verifier verifier;
    private final BooleanSupplier allowed;
    private static final class Grant {
        final String session, device, ticket;
        boolean started;
        Runnable cancel;
        Consumer<Boolean> response;
        void finish(boolean value) {
            if (response==null) return;
            Consumer<Boolean> callback=response;
            response=null;
            callback.accept(value);
        }
        Grant(String session, String device, String ticket) { this.session=session; this.device=device; this.ticket=ticket; }
        boolean matches(String s,String d,String t) { return session.equals(s) && device.equals(d) && ticket.equals(t); }
    }
    PersonalTransportGate(Sender sender, Verifier verifier, BooleanSupplier allowed) {
        this.sender=sender; this.verifier=verifier; this.allowed=allowed;
    }
    boolean inUse() { return !grants.isEmpty(); }
    void reset() { for (String id : new java.util.ArrayList<>(grants.keySet())) forget(id); }
    void forget(String id) {
        Grant grant=grants.remove(id);
        if (grant!=null && !grant.started) {
            if (grant.cancel!=null) grant.cancel.run();
            grant.finish(false);
        }
    }

    void command(JSONObject params, Consumer<Boolean> done) throws Exception {
        JSONObject cmd = params.getJSONObject("command");
        String session=params.getString("sessionId"), device=params.getString("deviceId"), ticket=params.getString("ticket");
        String id=cmd.getString("id"), op=cmd.getString("op");
        if (params.length()!=4 || !UUID.matcher(session).matches() || !UUID.matcher(device).matches() ||
            !UUID.matcher(id).matches() || !TICKET.matcher(ticket).matches() ||
            cmd.toString().getBytes(StandardCharsets.UTF_8).length>16384) throw new IllegalArgumentException("Invalid personal transport command");
        Grant current=grants.get(id);
        if (!"start".equals(op)) {
            if (!("stop".equals(op) || "peer".equals(op))) throw new IllegalArgumentException("Invalid transport operation");
            if (current==null && "stop".equals(op)) { done.accept(true); return; }
            if (current==null || !current.matches(session,device,ticket)) throw new IllegalStateException("Stale personal transport");
            if ("stop".equals(op)) {
                forget(id);
                if (current.started) sender.send(cmd);
            } else {
                if (!current.started || !allowed.getAsBoolean()) throw new IllegalStateException("Transport unavailable");
                sender.send(cmd);
            }
            done.accept(true);
            return;
        }
        if (!"viewer".equals(cmd.optString("role")) || current!=null || grants.size()>=12 || !allowed.getAsBoolean())
            throw new IllegalStateException("Personal viewer transport unavailable");
        Grant pending=new Grant(session,device,ticket);
        pending.response=done;
        grants.put(id,pending);
        try {
            pending.cancel=verifier.check(Json.object("sessionId",session,"deviceId",device,"punchId",id,"ticket",ticket,"role","viewer"), verified -> {
                boolean accepted=false;
                if (grants.get(id)==pending) {
                    try {
                        if (verified && allowed.getAsBoolean()) { sender.send(cmd); pending.started=true; accepted=true; }
                    } catch (Exception ignored) { /* The native worker closed during verification. */ }
                    if (!accepted) grants.remove(id,pending);
                }
                pending.finish(accepted);
            });
        } catch (RuntimeException failure) { grants.remove(id,pending); throw failure; }
    }
}
