package cloud.babagan.meeting;

import android.app.Activity;
import android.app.Application;
import android.app.Instrumentation;
import android.content.Intent;
import android.os.Bundle;
import android.webkit.CookieManager;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/** Run login, logout and verify in separate processes on an empty test emulator. */
public final class SessionPersistenceProbe extends Instrumentation {
    private static final String URL = "https://session-probe.invalid/";
    private String step;

    @Override public void onCreate(Bundle args) {
        step = args.getString("step");
        start();
    }

    @Override public void onStart() {
        Bundle report = new Bundle();
        try {
            boolean login = "login".equals(step);
            boolean logout = "logout".equals(step);
            if (!login && !logout && !"verify".equals(step)) throw new AssertionError("Unknown step");
            CountDownLatch stopped = new CountDownLatch(1);
            Application app = (Application) getTargetContext().getApplicationContext();
            app.registerActivityLifecycleCallbacks(new Application.ActivityLifecycleCallbacks() {
                @Override public void onActivityStopped(Activity a) { if (a instanceof MainActivity) stopped.countDown(); }
                @Override public void onActivityDestroyed(Activity a) {}
                @Override public void onActivityCreated(Activity a, Bundle b) {}
                @Override public void onActivityPaused(Activity a) {}
                @Override public void onActivityResumed(Activity a) {}
                @Override public void onActivityStarted(Activity a) {}
                @Override public void onActivitySaveInstanceState(Activity a, Bundle b) {}
            });
            Activity activity = startActivitySync(new Intent(getTargetContext(), MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK).putExtra("bridge-test", true).putExtra("projection-test", true));
            CookieManager cookies = CookieManager.getInstance();
            if (present(cookies) != logout) throw new AssertionError("Unexpected persisted session at " + step);
            if (login || logout) {
                cookies.setCookie(URL, "__Host-test_session=marker; Path=/; HttpOnly; Secure; SameSite=Strict; "
                    + (login ? "Max-Age=1209600" : "Max-Age=0"));
                if (present(cookies) != login) throw new AssertionError("WebView rejected the test cookie");
                runOnMainSync(() -> activity.moveTaskToBack(true));
                if (!stopped.await(6, TimeUnit.SECONDS)) throw new AssertionError("Activity did not stop");
            }
            report.putString("passed", step);
            finish(Activity.RESULT_OK, report);
        } catch (Exception | AssertionError failure) {
            report.putString("failed", failure.toString());
            finish(Activity.RESULT_CANCELED, report);
        }
    }

    private static boolean present(CookieManager cookies) {
        String value = cookies.getCookie(URL);
        return value != null && value.contains("__Host-test_session=marker");
    }
}
