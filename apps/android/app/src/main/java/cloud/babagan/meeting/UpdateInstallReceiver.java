package cloud.babagan.meeting;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.*;
import android.content.pm.PackageInstaller;
import android.os.Build;
import android.widget.Toast;

public final class UpdateInstallReceiver extends BroadcastReceiver {
    static final String ACTION = "cloud.babagan.meeting.UPDATE_RESULT";
    private static final String CHANNEL = "app_updates";
    private static final int NOTIFICATION_ID = 101;

    @Override public void onReceive(Context context,Intent intent){
        if (!ACTION.equals(intent.getAction())) return;
        int status=intent.getIntExtra(PackageInstaller.EXTRA_STATUS,PackageInstaller.STATUS_FAILURE);
        if(status==PackageInstaller.STATUS_PENDING_USER_ACTION){
            Intent confirmation=Build.VERSION.SDK_INT>=33?intent.getParcelableExtra(Intent.EXTRA_INTENT,Intent.class):intent.getParcelableExtra(Intent.EXTRA_INTENT);
            if(confirmation!=null&&!MainActivity.receiveInstallResult(confirmation, false))Toast.makeText(context,"Open Babagan to check and finish the update.",Toast.LENGTH_LONG).show();
            return;
        }

        boolean installed = status == PackageInstaller.STATUS_SUCCESS;
        boolean hasUpdater = MainActivity.receiveInstallResult(null, installed);
        if (!installed) {
            Toast.makeText(context,"Babagan update was not installed. You can try again from the client.",Toast.LENGTH_LONG).show();
        } else if (!hasUpdater) {
            offerReopen(context);
            Context app = context.getApplicationContext();
            PendingResult result = goAsync();
            new Thread(() -> {
                try {
                    UpdateManager.removeInstalledDownloads(app);
                } finally {
                    result.finish();
                }
            }, "Babagan-update-cache").start();
        }
    }

    private static void offerReopen(Context context) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (!manager.areNotificationsEnabled()) return;
        Intent launch = context.getPackageManager().getLaunchIntentForPackage(context.getPackageName());
        if (launch == null) return;
        // The installation can replace this process while Babagan is in the
        // background. A notification lets the user reopen it through Android.
        PendingIntent open = PendingIntent.getActivity(context, 0, launch, PendingIntent.FLAG_IMMUTABLE);
        manager.createNotificationChannel(new NotificationChannel(CHANNEL, "App updates", NotificationManager.IMPORTANCE_DEFAULT));
        try {
            manager.notify(NOTIFICATION_ID, new Notification.Builder(context, CHANNEL)
                .setSmallIcon(R.drawable.ic_babagan)
                .setContentTitle("Babagan updated")
                .setContentText("Tap to reopen Babagan.")
                .setContentIntent(open)
                .setAutoCancel(true)
                .build());
        } catch (SecurityException ignored) {
            // Notification permission can change independently of installation.
        }
    }

    static void clearCompletionNotification(Context context) {
        context.getSystemService(NotificationManager.class).cancel(NOTIFICATION_ID);
    }
}
