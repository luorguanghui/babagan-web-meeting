package cloud.babagan.meeting;

import android.graphics.Canvas;
import android.graphics.Rect;
import android.graphics.SurfaceTexture;
import android.view.Gravity;
import android.view.TextureView;
import android.view.View;
import android.widget.FrameLayout;
import java.util.ArrayList;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** Overlay in the Activity's own window. All coordinates are WebView physical pixels. */
final class ScreenPreviewView extends FrameLayout implements TextureView.SurfaceTextureListener {
    private final TextureView video;
    private final ArrayList<Rect> holes = new ArrayList<>();
    private final ScreenCaptureService capture;
    final String session;

    ScreenPreviewView(FrameLayout parent, ScreenCaptureService capture, String session) {
        super(parent.getContext());
        this.capture = capture;
        this.session = session;
        setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        video = new TextureView(getContext());
        video.setOpaque(false);
        video.setSurfaceTextureListener(this);
        addView(video, new LayoutParams(1, 1, Gravity.TOP | Gravity.LEFT));
        parent.addView(this, new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT));
    }

    private static Rect bounds(JSONObject position, int dx, int dy) throws JSONException {
        int x = position.getInt("x"), y = position.getInt("y");
        int w = position.getInt("width"), h = position.getInt("height");
        if (x < -32768 || y < -32768 || x > 32768 || y > 32768 ||
                w < 1 || h < 1 || w > 16384 || h > 16384) throw new JSONException("Invalid preview bounds");
        return new Rect(dx + x, dy + y, dx + x + w, dy + y + h);
    }

    void place(JSONObject command, View web, boolean fullscreen) throws JSONException {
        int[] origin = new int[2], parent = new int[2];
        web.getLocationInWindow(origin);
        ((View) getParent()).getLocationInWindow(parent);
        int dx = fullscreen ? 0 : origin[0] - parent[0];
        int dy = fullscreen ? 0 : origin[1] - parent[1];
        Rect area = bounds(command.getJSONObject("rect"), dx, dy);
        JSONArray controls = command.getJSONArray("holes");
        if (controls.length() > 32) throw new JSONException("Too many preview exclusions");
        holes.clear();
        for (int i = 0; i < controls.length(); i++) holes.add(bounds(controls.getJSONObject(i), dx, dy));
        LayoutParams layout = (LayoutParams) video.getLayoutParams();
        layout.leftMargin = area.left;
        layout.topMargin = area.top;
        layout.width = area.width();
        layout.height = area.height();
        video.setLayoutParams(layout);
        bringToFront();
        invalidate();
    }

    @Override protected void dispatchDraw(Canvas canvas) {
        int save = canvas.save();
        for (Rect hole : holes) canvas.clipOutRect(hole);
        super.dispatchDraw(canvas);
        canvas.restoreToCount(save);
    }

    void remove() {
        if (getParent() instanceof FrameLayout parent) parent.removeView(this);
    }

    @Override public void onSurfaceTextureAvailable(SurfaceTexture target, int width, int height) {
        onSurfaceTextureSizeChanged(target, width, height);
        capture.previewSurface(session, target, true);
    }

    @Override public void onSurfaceTextureSizeChanged(SurfaceTexture target, int width, int height) {
        int longest = Math.max(1, Math.max(width, height));
        target.setDefaultBufferSize(ScreenThumbnail.dimension(width, longest), ScreenThumbnail.dimension(height, longest));
    }

    @Override public boolean onSurfaceTextureDestroyed(SurfaceTexture target) {
        // EGL releases the surface asynchronously after its last swap.
        capture.previewSurface(session, target, false);
        return false;
    }

    @Override public void onSurfaceTextureUpdated(SurfaceTexture target) {}
}
