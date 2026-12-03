package cloud.babagan.meeting;

import android.content.*;
import android.content.pm.PackageInstaller;
import android.os.Build;
import android.widget.Toast;

public final class UpdateInstallReceiver extends BroadcastReceiver {
    @Override public void onReceive(Context context,Intent intent){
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
}
