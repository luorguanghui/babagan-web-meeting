package cloud.babagan.meeting;

import java.util.ArrayList;
import java.util.List;
import java.util.function.Consumer;
import org.json.JSONObject;
import org.junit.Test;
import static org.junit.Assert.*;

public class PersonalTransportGateTest {
    static final String SESSION="11111111-1111-4111-8111-111111111111";
    static final String DEVICE="22222222-2222-4222-8222-222222222222";
    static final String ID="33333333-3333-4333-8333-333333333333";
    static final String TOKEN="a".repeat(43);
    private final List<JSONObject> sent=new ArrayList<>();
    private final List<Boolean> answers=new ArrayList<>();
    private Consumer<Boolean> reply;
    private boolean usable=true, cancelled=false;
    private final PersonalTransportGate gate=new PersonalTransportGate(sent::add,(proof,complete)->{
        assertEquals(5,proof.length());assertEquals(SESSION,proof.optString("sessionId"));
        assertEquals(DEVICE,proof.optString("deviceId"));assertEquals("viewer",proof.optString("role"));
        assertEquals(TOKEN,proof.optString("ticket"));assertEquals(ID,proof.optString("punchId"));
        reply=complete;return ()->cancelled=true;
    },()->usable);
    private JSONObject request(String op) {
        JSONObject cmd=Json.object("op",op,"id",ID);
        if ("start".equals(op))cmd=Json.object("op",op,"id",ID,"role","viewer");
        return Json.object("sessionId",SESSION,"deviceId",DEVICE,"ticket",TOKEN,"command",cmd);
    }
    @Test public void stopInvalidatesPendingProofAndReplyOnlyOnce() throws Exception {
        gate.command(request("start"),answers::add);
        assertThrows(IllegalStateException.class,()->gate.command(request("peer"),answers::add));
        gate.command(request("stop"),answers::add);reply.accept(true);
        assertTrue(cancelled);assertEquals(List.of(false,true),answers);assertTrue(sent.isEmpty());assertFalse(gate.inUse());
    }
    @Test public void onlyApprovedViewerCanDriveTheBoundTransport() throws Exception {
        JSONObject start=request("start");start.getJSONObject("command").put("role","sharer");
        assertThrows(IllegalStateException.class,()->gate.command(start,answers::add));
        gate.command(request("start"),answers::add);reply.accept(true);
        assertEquals("start",sent.get(0).getString("op"));
        assertThrows(IllegalStateException.class,()->gate.command(request("peer").put("deviceId",ID),answers::add));
        assertThrows(IllegalStateException.class,()->gate.command(request("stop").put("sessionId",ID),answers::add));
        gate.command(request("peer"),answers::add);
        gate.command(request("stop"),answers::add);
        assertEquals(List.of(true,true,true),answers);assertFalse(gate.inUse());assertEquals(3,sent.size());
    }
    @Test public void deniedResetOrChangedEligibilityCannotStartWorker() throws Exception {
        gate.command(request("start"),answers::add);reply.accept(false);
        gate.command(request("start"),answers::add);gate.reset();reply.accept(true);
        gate.command(request("start"),answers::add);usable=false;reply.accept(true);
        assertTrue(sent.isEmpty());assertFalse(gate.inUse());assertEquals(List.of(false,false,false),answers);
    }
}
