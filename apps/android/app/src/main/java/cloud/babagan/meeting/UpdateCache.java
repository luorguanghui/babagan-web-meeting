package cloud.babagan.meeting;

import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

final class UpdateCache {
    private static final String VERSION = "[0-9]+\\.[0-9]+\\.[0-9]+";
    private static final Pattern APK = Pattern.compile("Babagan-(" + VERSION + ")\\.apk(?:\\.part)?");

    static File directory(File filesDirectory) {
        return new File(filesDirectory, "updates");
    }

    static void removeInstalled(File filesDirectory, String installedVersion) {
        if (installedVersion == null || !installedVersion.matches(VERSION)) return;

        File directory = directory(filesDirectory);
        if (!Files.isDirectory(directory.toPath(), LinkOption.NOFOLLOW_LINKS)) return;
        File[] entries = directory.listFiles();
        if (entries == null) return;

        for (File entry : entries) {
            Matcher match = APK.matcher(entry.getName());
            if (!match.matches() || UpdateVerifier.compareVersions(match.group(1), installedVersion) > 0
                || !Files.isRegularFile(entry.toPath(), LinkOption.NOFOLLOW_LINKS)) continue;
            try {
                Files.deleteIfExists(entry.toPath());
            } catch (IOException ignored) {
                // Retry cache cleanup on next launch.
            }
        }
    }
}
