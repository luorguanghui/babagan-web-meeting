package cloud.babagan.meeting;

import java.io.File;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

public class UpdateCacheTest {
    @Rule public final TemporaryFolder files = new TemporaryFolder();

    @Test public void removesInstalledAndOlderDownloadsWhileRetainingNewerDownloads() throws Exception {
        files.newFolder("updates");
        File installed = files.newFile("updates/Babagan-0.10.0.apk");
        File older = files.newFile("updates/Babagan-0.9.0.apk");
        File olderPartial = files.newFile("updates/Babagan-0.9.0.apk.part");
        File newer = files.newFile("updates/Babagan-0.11.0.apk");
        File newerPartial = files.newFile("updates/Babagan-0.12.0.apk.part");

        UpdateCache.removeInstalled(files.getRoot(), "0.10.0");

        assertFalse(installed.exists());
        assertFalse(older.exists());
        assertFalse(olderPartial.exists());
        assertTrue(newer.exists());
        assertTrue(newerPartial.exists());
    }

    @Test public void leavesFilesOutsideTheManagedCacheAndUnrelatedEntriesAlone() throws Exception {
        File downloads = files.newFolder("downloads");
        File manualDownload = new File(downloads, "Babagan-0.1.6.apk");
        assertTrue(manualDownload.createNewFile());
        files.newFolder("updates");
        File backup = files.newFile("updates/Babagan-0.1.6.apk.bak");
        File invalidVersion = files.newFile("updates/Babagan-0.1.apk");
        File directory = files.newFolder("updates", "Babagan-0.1.6.apk");

        UpdateCache.removeInstalled(files.getRoot(), "0.1.7");

        assertTrue(manualDownload.exists());
        assertTrue(backup.exists());
        assertTrue(invalidVersion.exists());
        assertTrue(directory.isDirectory());
    }

    @Test public void retainsCachedDownloadsWhenTheInstalledVersionIsUnknown() throws Exception {
        files.newFolder("updates");
        File cached = files.newFile("updates/Babagan-0.1.6.apk");

        UpdateCache.removeInstalled(files.getRoot(), null);
        UpdateCache.removeInstalled(files.getRoot(), "unknown");

        assertTrue(cached.exists());
    }
}
