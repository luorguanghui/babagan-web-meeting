package cloud.babagan.meeting;

import android.Manifest;
import android.app.*;
import android.content.*;
import android.content.pm.PackageManager;
import android.media.projection.MediaProjectionManager;
import android.net.Uri;
import android.os.*;
import android.webkit.*;
import android.widget.TextView;
import android.widget.Toast;
import androidx.webkit.*;
import org.json.JSONObject;
import java.util.*;

public final class MainActivity extends Activity implements ScreenCaptureService.Listener {
    static final String ORIGIN=UpdateVerifier.ORIGIN;
    private WebView web;
    private android.widget.FrameLayout content;
    private ScreenPreviewView preview;
    private SfuReceiver sfuReceiver;
    private AppNetwork appNetwork;
    private TextView networkStatus;
    private final Runnable networkListener=this::networkChanged;
    private String pendingPage,failedNetworkPage,loadingPage;
    private long loadingNetworkRevision;
    private WebViewFullscreen fullscreen;
    private WebViewPictureInPicture pictureInPicture;
    private CommunicationAudioRouter audioRoutes;
    private P2pTransport p2p;
    private PersonalTransportGate personalTransport;
    private PersonalTransportVerifier transportVerifier;
    private long documentEpoch;
    private JavaScriptReplyProxy reply;
    private ScreenCaptureService capture;
    private boolean bound,ownsActivity;
    private volatile boolean joined,visible;
    private boolean personalSessionActive;
    private boolean microphoneEnabled;
    private boolean notificationMute;
    static void muteFromNotification() {
        MainActivity activity = active.get();
        if (activity != null && activity.joined && activity.microphoneEnabled && activity.notificationMute)
            activity.send(Json.object("v",1,"event","microphone.mute"));
    }
    private int lastImeCssHeight = -1;
    private ValueCallback<Uri[]> fileChooserCallback;
    private static final int FILE_CHOOSER_REQUEST = 41;
    private final CaptureGate gate=new CaptureGate();
    private String pendingId,pendingSession;
    private JSONObject pendingParams;
    private String consentSession;
    private boolean projectionPromptActive;
    private String audioPermissionSession;
    private Object audioPermissionOwner,bluetoothPermissionOwner;
    private PermissionRequest microphoneRequest;
    private String bluetoothPermissionRequest;
    private long bluetoothPermissionGeneration;
    private boolean bluetoothPermissionInFlight;
    private final RuntimePermissionQueue runtimePermissions=new RuntimePermissionQueue(this::launchRuntimePermission,this::launchPendingScreenConsent);
    private final Object notificationPermissionOwner=new Object();
    private UpdateManager updater;
    private final Handler updateTimer=new Handler(Looper.getMainLooper());
    private final Runnable periodicUpdate=new Runnable(){public void run(){if(!visible||updater==null)return;if(appNetwork.available())updater.check(null);updateTimer.postDelayed(this,30*60*1000L);}};
    private android.window.OnBackInvokedCallback backCallback;
    private static java.lang.ref.WeakReference<MainActivity> active=new java.lang.ref.WeakReference<>(null);
    static void servicesChanged(){MainActivity activity=active.get();if(activity!=null)activity.runOnUiThread(activity::updateBusyState);}
    static boolean receiveInstallResult(Intent confirmation, boolean installed) {
        MainActivity activity = active.get();
        if (activity == null || activity.updater == null) return false;
        if (confirmation != null) activity.updater.confirmation(confirmation);
        else activity.updater.installFinished(installed);
        return true;
    }
    private final ServiceConnection connection=new ServiceConnection(){
        public void onServiceConnected(ComponentName name,IBinder binder){
            ScreenCaptureService service=((ScreenCaptureService.LocalBinder)binder).service();
            if(service.attachListener(MainActivity.this))capture=service;
            else {Toast.makeText(MainActivity.this,"Another meeting already owns screen sharing",Toast.LENGTH_LONG).show();finish();}
        }
        public void onServiceDisconnected(ComponentName name){capture=null;cancelCapture("service-disconnected");}
    };

    @Override public void onCreate(Bundle state){
        super.onCreate(state);
        MainActivity previous=active.get();
        if(previous!=null&&!previous.isFinishing()&&!previous.isDestroyed()){previous.handleIncoming(getIntent());finish();return;}
        ownsActivity=true;
        active=new java.lang.ref.WeakReference<>(this);
        UpdateInstallReceiver.clearCompletionNotification(this);
        if(Build.VERSION.SDK_INT>=33){backCallback=this::handleBack;getOnBackInvokedDispatcher().registerOnBackInvokedCallback(android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT,backCallback);}
        appNetwork=AppNetwork.get(this);
        web=new WebView(this);
        web.setBackgroundColor(0xfffaf9f6);
        content=new android.widget.FrameLayout(this);
        android.widget.FrameLayout viewport=new android.widget.FrameLayout(this);
        content.setBackgroundColor(0xfffffcf8);
        viewport.addView(web,new android.widget.FrameLayout.LayoutParams(android.view.ViewGroup.LayoutParams.MATCH_PARENT,android.view.ViewGroup.LayoutParams.MATCH_PARENT));
        networkStatus=new TextView(this);
        networkStatus.setGravity(android.view.Gravity.CENTER);
        networkStatus.setBackgroundColor(0xfffaf9f6);
        networkStatus.setText(AppNetwork.UNAVAILABLE);
        networkStatus.setAccessibilityLiveRegion(android.view.View.ACCESSIBILITY_LIVE_REGION_POLITE);
        networkStatus.setClickable(true);
        networkStatus.setVisibility(android.view.View.GONE);
        viewport.addView(networkStatus,new android.widget.FrameLayout.LayoutParams(android.view.ViewGroup.LayoutParams.MATCH_PARENT,android.view.ViewGroup.LayoutParams.MATCH_PARENT));
        content.addView(viewport,new android.widget.FrameLayout.LayoutParams(android.view.ViewGroup.LayoutParams.MATCH_PARENT,android.view.ViewGroup.LayoutParams.MATCH_PARENT));
        if(Build.VERSION.SDK_INT>=30)getWindow().setDecorFitsSystemWindows(false);
        else getWindow().getDecorView().setSystemUiVisibility(android.view.View.SYSTEM_UI_FLAG_LAYOUT_STABLE|android.view.View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN|android.view.View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
        setContentView(content);
        fullscreen=new WebViewFullscreen(this,content);
        pictureInPicture=new WebViewPictureInPicture(this,content,this::send);
        audioRoutes=new CommunicationAudioRouter(this,()->visible,this::send);
        p2p=new P2pTransport(this,appNetwork,this::send);
        transportVerifier=new PersonalTransportVerifier(appNetwork,this::runOnUiThread);
        personalTransport=new PersonalTransportGate(cmd -> p2p.command(Json.object("command",cmd)), transportVerifier::verify,
            () -> !joined && !isDestroyed() && !isFinishing() && web!=null && trusted(web.getUrl()) && p2p.available());
        p2p.setPersonalGate(personalTransport);
        content.setOnApplyWindowInsetsListener((view,insets)->{
            int left=insets.getSystemWindowInsetLeft(),top=insets.getSystemWindowInsetTop(),right=insets.getSystemWindowInsetRight(),bottom=insets.getSystemWindowInsetBottom(),keyboard=0;
            if(Build.VERSION.SDK_INT>=30){android.graphics.Insets bars=insets.getInsets(android.view.WindowInsets.Type.systemBars());left=bars.left;top=bars.top;right=bars.right;bottom=bars.bottom;keyboard=insets.getInsets(android.view.WindowInsets.Type.ime()).bottom;}
            int cutLeft=0,cutTop=0,cutRight=0,cutBottom=0;
            if(Build.VERSION.SDK_INT>=28){android.view.DisplayCutout cutout=insets.getDisplayCutout();if(cutout!=null){cutLeft=cutout.getSafeInsetLeft();cutTop=cutout.getSafeInsetTop();cutRight=cutout.getSafeInsetRight();cutBottom=cutout.getSafeInsetBottom();}}
            boolean fullscreenActive=fullscreen!=null&&fullscreen.active();
            int[] edges=WindowViewportInsets.resolve(pictureInPicture!=null&&pictureInPicture.occupiesWindow(),fullscreenActive,left,top,right,bottom,
                cutLeft,cutTop,cutRight,cutBottom,keyboard);
            if(fullscreenActive){fullscreen.fitKeyboard(edges[3]);edges[3]=0;}
            float density=getResources().getDisplayMetrics().density;
            int imeCss=density>0f?Math.round(Math.max(0,keyboard)/density):0;
            if(imeCss!=lastImeCssHeight){lastImeCssHeight=imeCss;send(Json.object("v",1,"event","viewport.ime","height",imeCss,"visible",imeCss>0));}
            android.widget.FrameLayout.LayoutParams layout=(android.widget.FrameLayout.LayoutParams)viewport.getLayoutParams();
            if(layout.leftMargin!=edges[0]||layout.topMargin!=edges[1]||layout.rightMargin!=edges[2]||layout.bottomMargin!=edges[3]){layout.setMargins(edges[0],edges[1],edges[2],edges[3]);viewport.setLayoutParams(layout);}
            // The native container already reserves these insets. Deliver zeroes
            // so newer WebViews can also clear their previous visual viewport state.
            if(Build.VERSION.SDK_INT>=30)return new android.view.WindowInsets.Builder(insets)
                .setInsets(android.view.WindowInsets.Type.systemBars()|android.view.WindowInsets.Type.displayCutout()|android.view.WindowInsets.Type.ime(),
                    android.graphics.Insets.NONE).build();
            return insets.consumeSystemWindowInsets();
        });
        content.requestApplyInsets();
        WebSettings settings=web.getSettings();
        settings.setJavaScriptEnabled(true);settings.setDomStorageEnabled(true);settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setAllowFileAccess(false);settings.setAllowContentAccess(false);settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setUserAgentString(settings.getUserAgentString()+" BabaganAndroid/"+BuildConfig.VERSION_NAME);
        CookieManager.getInstance().setAcceptThirdPartyCookies(web,false);
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG);
        if(!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)){
            new AlertDialog.Builder(this).setTitle("Update Android System WebView").setMessage("Babagan needs a current Android System WebView to connect its secure native screen sharing bridge.").setPositiveButton("Close",(dialog,which)->finish()).setCancelable(false).show();return;
        }
        if(WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER))WebViewCompat.addWebMessageListener(web,"BabaganAndroid",Collections.singleton(ORIGIN),(view,message,sourceOrigin,isMainFrame,proxy)->{
            if(!isMainFrame||!ORIGIN.equals(sourceOrigin.toString())||!trusted(web.getUrl()))return;
            reply=proxy;handleMessage(message.getData());
        });
        web.setWebViewClient(new WebViewClient(){
            @Override public WebResourceResponse shouldInterceptRequest(WebView view,WebResourceRequest request){
                if(BuildConfig.DEBUG&&getIntent().getBooleanExtra("bridge-test",false)&&trusted(request.getUrl().toString())&&"/__android_bridge_test__".equals(request.getUrl().getPath())){
                    try{return new WebResourceResponse("text/html","UTF-8",getAssets().open("native-bridge-test.html"));}catch(java.io.IOException ignored){}
                }
                return null;
            }
            @Override public boolean shouldOverrideUrlLoading(WebView view,WebResourceRequest request){
                if(!request.isForMainFrame())return false;
                if(trusted(request.getUrl().toString()))return false;
                String scheme=request.getUrl().getScheme();
                if(request.hasGesture()&&("https".equals(scheme)||"mailto".equals(scheme)))try{startActivity(new Intent(Intent.ACTION_VIEW,request.getUrl()));}catch(ActivityNotFoundException ignored){}
                return true;
            }
            @Override public void onPageStarted(WebView view,String url,android.graphics.Bitmap icon){
                documentEpoch++;
                personalSessionActive=false;
                p2p.reset(null);
                loadingPage=url;loadingNetworkRevision=appNetwork.revision();failedNetworkPage=null;
                lastImeCssHeight=-1;cancelFileChooser();
                if(pictureInPicture!=null)pictureInPicture.release("navigation");if(fullscreen!=null)fullscreen.exit();joined=false;cancelMeetingPermissions("navigation");microphoneState(false);reply=null;updateBusyState();
            }
            @Override public void onReceivedError(WebView view,WebResourceRequest request,WebResourceError error){
                if(!request.isForMainFrame()||!"GET".equals(request.getMethod()))return;
                String target=request.getUrl().toString();
                if(!trusted(target)||!target.equals(loadingPage))return;
                int code=error.getErrorCode();
                if(code!=ERROR_HOST_LOOKUP&&code!=ERROR_CONNECT&&code!=ERROR_IO&&code!=ERROR_TIMEOUT&&code!=ERROR_UNKNOWN)return;
                failedNetworkPage=target;
                if(!appNetwork.available()||loadingNetworkRevision!=appNetwork.revision())view.post(MainActivity.this::advanceNetworkNavigation);
            }
            @Override public boolean onRenderProcessGone(WebView view,RenderProcessGoneDetail detail){closeSfuReceiver();joined=false;reply=null;p2p.reset(null);finish();return true;}
            @Override public void onReceivedSslError(WebView view,SslErrorHandler handler,android.net.http.SslError error){handler.cancel();}
        });
        web.setWebChromeClient(new WebChromeClient(){
            @Override public void onShowCustomView(android.view.View view,CustomViewCallback callback){
                if(fullscreen==null||web==null||!trusted(web.getUrl())||isFinishing()||isDestroyed()||(pictureInPicture!=null&&pictureInPicture.occupiesWindow())){WebViewFullscreen.reject(callback);return;}
                try{fullscreen.show(view,callback);}catch(RuntimeException error){android.util.Log.w("Babagan","Could not attach fullscreen view");}
            }
            @Override public void onHideCustomView(){if(fullscreen!=null)fullscreen.exit();}
            @Override public boolean onConsoleMessage(ConsoleMessage message){if(BuildConfig.DEBUG&&message.message().startsWith("BABAGAN_TEST ")){android.util.Log.i("BabaganTest",message.message());return true;}return super.onConsoleMessage(message);}
            @Override public void onPermissionRequest(PermissionRequest request){
                runOnUiThread(()->{
                    if(web==null||isFinishing()||isDestroyed()||!ORIGIN.equals(request.getOrigin().toString().replaceAll("/$",""))||!trusted(web.getUrl())){request.deny();return;}
                    boolean audio=Arrays.asList(request.getResources()).contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE);
                    if(!audio){request.deny();return;}
                    if(checkSelfPermission(Manifest.permission.RECORD_AUDIO)==PackageManager.PERMISSION_GRANTED){request.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});return;}
                    cancelWebMicrophonePermission();microphoneRequest=request;
                    runtimePermissions.request(Manifest.permission.RECORD_AUDIO,request,result->{
                        if(microphoneRequest!=request)return;
                        microphoneRequest=null;
                        boolean granted=result==RuntimePermissionQueue.Result.GRANTED&&checkSelfPermission(Manifest.permission.RECORD_AUDIO)==PackageManager.PERMISSION_GRANTED;
                        try{if(granted&&web!=null&&trusted(web.getUrl())&&!isFinishing()&&!isDestroyed())request.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});else request.deny();}
                        catch(IllegalStateException ignored){/* WebView cancelled the owning document. */}
                    });
                });
            }
            @Override public boolean onShowFileChooser(WebView view,ValueCallback<Uri[]> callback,FileChooserParams params){
                if(web==null||!trusted(web.getUrl())||isFinishing()||isDestroyed()){callback.onReceiveValue(null);return true;}
                cancelFileChooser();
                fileChooserCallback=callback;
                try{
                    Intent intent=params.createIntent();
                    if(params.getMode()==FileChooserParams.MODE_OPEN_MULTIPLE)intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE,true);
                    startActivityForResult(intent,FILE_CHOOSER_REQUEST);
                    return true;
                }catch(ActivityNotFoundException|SecurityException error){
                    cancelFileChooser();
                    return false;
                }
            }
            @Override public void onPermissionRequestCanceled(PermissionRequest request){runOnUiThread(()->{if(microphoneRequest==request)microphoneRequest=null;runtimePermissions.cancel(request);});}
        });
        bound=bindService(new Intent(this,ScreenCaptureService.class),connection,BIND_AUTO_CREATE);
        updater=new UpdateManager(this,appNetwork,()->!visible||meetingBusy(),this::send);
        appNetwork.addListener(networkListener);
        String target=getIntent().getDataString();
        if(BuildConfig.DEBUG&&getIntent().getBooleanExtra("bridge-test",false))target=ORIGIN+"/__android_bridge_test__?mode="+(getIntent().getBooleanExtra("projection-test",false)?"projection":"synthetic")
            +(getIntent().getBooleanExtra("sender-test",false)?"&sender=1":"");
        navigateWhenConnected(entryUrl(target));
        if(Build.VERSION.SDK_INT>=33&&checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)!=PackageManager.PERMISSION_GRANTED)runtimePermissions.request(Manifest.permission.POST_NOTIFICATIONS,notificationPermissionOwner,result->{});
    }

    static boolean trusted(String value){
        if(value==null)return false;
        try{java.net.URI uri=java.net.URI.create(value);return "https".equals(uri.getScheme())&&"meet.babagan.cloud".equals(uri.getHost())&&uri.getRawUserInfo()==null&&(uri.getPort()==-1||uri.getPort()==443);}catch(IllegalArgumentException e){return false;}
    }
    static String entryUrl(String target){return trusted(target)?target:ORIGIN+"/client?clientVersion="+BuildConfig.VERSION_NAME;}
    private boolean meetingBusy(){return ClientActivityPolicy.busy(joined,gate.current()!=null,ScreenCaptureService.hasActiveCapture())
        ||personalSessionActive||(personalTransport!=null&&personalTransport.inUse())||MicrophoneService.isActive()
        ||(pictureInPicture!=null&&pictureInPicture.occupiesWindow());}
    private void updateBusyState(){if(updater!=null)updater.busyChanged();}
    private void navigateWhenConnected(String target){
        pendingPage=target;
        failedNetworkPage=null;
        advanceNetworkNavigation();
    }
    private void networkChanged(){
        if(p2p!=null)p2p.networkChanged();
        advanceNetworkNavigation();
        if(visible&&!isFinishing()&&updater!=null&&appNetwork.available())updater.check(null);
    }
    private void advanceNetworkNavigation(){
        if(web==null||isFinishing()||isDestroyed())return;
        String target=pendingPage;
        if(target==null&&!meetingBusy())target=failedNetworkPage;
        boolean available=appNetwork.available();
        networkStatus.setVisibility(target!=null&&!available?android.view.View.VISIBLE:android.view.View.GONE);
        if(target==null||!available)return;
        pendingPage=null;
        failedNetworkPage=null;
        web.loadUrl(target);
    }
    @Override protected void onNewIntent(Intent intent){super.onNewIntent(intent);handleIncoming(intent);}
    private void handleIncoming(Intent intent){
        if(pictureInPicture!=null&&pictureInPicture.handleReturn(intent))return;
        String target=intent.getDataString();
        if(!trusted(target)||web==null||target.equals(web.getUrl()))return;
        if(meetingBusy()){Toast.makeText(this,"Leave the current meeting before opening another room",Toast.LENGTH_LONG).show();return;}
        setIntent(intent);navigateWhenConnected(target);
    }
    private void microphoneState(boolean enabled){
        microphoneEnabled=enabled;
        if(!enabled){MicrophoneService.disable(this);updateBusyState();return;}
        boolean permission=checkSelfPermission(Manifest.permission.RECORD_AUDIO)==PackageManager.PERMISSION_GRANTED;
        if(!ClientActivityPolicy.canStartMicrophone(true,joined,permission,visible,MicrophoneService.isRequestedActive()))throw new IllegalStateException("Enable the microphone from the foreground meeting after granting audio permission");
        if(!MicrophoneService.isRequestedActive())MicrophoneService.enable(this,notificationMute);
        updateBusyState();
    }

    private void handleMessage(String text){
        String id=null;
        try{
            if(text==null||text.length()>100_000)throw new IllegalArgumentException("Invalid request size");
            JSONObject message=new JSONObject(text);id=message.getString("id");
            if(message.getInt("v")!=1||id.isEmpty()||id.length()>128)throw new IllegalArgumentException("Unsupported bridge request");
            JSONObject params=message.optJSONObject("params");if(params==null)params=new JSONObject();
            switch(message.getString("method")){
                case "client.info":{
                    JSONObject info=Json.object("platform","android","appVersion",BuildConfig.VERSION_NAME,"protocol",1,"screenCapture",true,"systemAudio",Build.VERSION.SDK_INT>=29,"maxScreenFrameRate",60,"pictureInPicture",pictureInPicture!=null&&pictureInPicture.supported(),"audioRouting",audioRoutes!=null&&audioRoutes.supported(),"nativeClipboard",true,"nativeImeInsets",true,"updateState",updater==null?Json.object("state","idle"):updater.currentState());
                    info.put("androidScreenSender",1);
                    info.put("androidSfuReceiver",1);
                    info.put("notificationMute",true);
                    if(p2p.available()){info.put("p2pTransport",1);info.put("personalP2pTransport",1);info.put("p2pProbeRound",1);}
                    success(id,info);break;
                }
                case "clipboard.read":{
                    if(!visible)throw new IllegalStateException("Clipboard access requires the app in foreground");
                    ClipboardManager cm=getSystemService(ClipboardManager.class);
                    String clipText="";
                    if(cm!=null&&cm.hasPrimaryClip()){
                        ClipData data=cm.getPrimaryClip();
                        if(data!=null&&data.getItemCount()>0){
                            CharSequence cs=data.getItemAt(0).coerceToText(this);
                            if(cs!=null){
                                String raw=cs.toString().replace("\0","");
                                clipText=raw.length()>8192?raw.substring(0,8192):raw;
                            }
                        }
                    }
                    success(id,Json.object("ok",true,"text",clipText));break;
                }
                case "clipboard.write":{
                    if(!visible)throw new IllegalStateException("Clipboard access requires the app in foreground");
                    String value=params.getString("text");
                    if(value.length()>8192||value.indexOf('\0')>=0)throw new IllegalArgumentException("Invalid clipboard text");
                    ClipboardManager cm=getSystemService(ClipboardManager.class);
                    if(cm==null)throw new IllegalStateException("Clipboard unavailable");
                    cm.setPrimaryClip(ClipData.newPlainText("Babagan",value));
                    success(id,Json.object("ok",true));break;
                }
                case "nativeReceiver.start":
                case "nativeReceiver.command":
                case "nativeReceiver.surface":
                case "nativeReceiver.close":
                    handleSfuReceiver(message.getString("method"),params);
                    success(id,Json.object("ok",true));break;
                case "meeting.state":
                    joined=params.getBoolean("joined");
                    if(joined && personalTransport.inUse())p2p.reset("personal-session-ended");
                    if(audioRoutes!=null)audioRoutes.meeting(joined);
                    if(!joined){if(!personalTransport.inUse())p2p.reset(null);cancelMeetingPermissions("meeting-left");if(pictureInPicture!=null)pictureInPicture.release("meeting-left");microphoneState(false);}
                    updateBusyState();success(id,Json.object("joined",joined));break;
                case "personal.sessionState":{
                    Object active=params.opt("active");
                    if(params.length()!=1||!(active instanceof Boolean))throw new IllegalArgumentException("Invalid personal session state");
                    personalSessionActive=(Boolean)active;
                    updateBusyState();
                    success(id,Json.object("active",personalSessionActive));
                    break;
                }
                case "personal.transport":{
                    final String requestId=id;
                    final long owner=documentEpoch;
                    personalTransport.command(params,ok -> {
                        if(owner!=documentEpoch || isFinishing() || isDestroyed())return;
                        if(ok) success(requestId,Json.object("ok",true));
                        else error(requestId,"denied","Personal transport authorization expired or was refused");
                    });
                    break;
                }
                case "p2p.command":
                    if (!joined || isFinishing() || isDestroyed()) throw new IllegalStateException("Join the meeting before starting transport");
                    p2p.command(params);
                    success(id,Json.object("ok",true));break;
                case "audio.routes":success(id,audioRoutes.snapshot());break;
                case "audio.select":{
                    final String requestId=id;audioRoutes.select(params.getString("deviceId"),new CommunicationAudioRouter.Completion(){public void success(JSONObject state){MainActivity.this.success(requestId,state);}public void failure(String code,String message){error(requestId,code,message);}});break;
                }
                case "audio.bluetoothPermission":requestBluetoothPermission(id);break;
                case "pictureInPicture.enter":{
                    if(!joined||!visible)throw new WebViewPictureInPicture.Failure("denied","Open picture in picture from the foreground meeting");
                    if(fullscreen!=null)fullscreen.exit();
                    success(id,pictureInPicture.enter(params.getString("sessionId"),pipDimension(params,"width"),pipDimension(params,"height")));break;
                }
                case "pictureInPicture.update":success(id,pictureInPicture.update(params.getString("sessionId"),pipDimension(params,"width"),pipDimension(params,"height")));break;
                case "pictureInPicture.exit":success(id,pictureInPicture.exit(params.getString("sessionId"),params.optBoolean("returnToMeeting",false)));break;
                case "microphone.state":
                    boolean enabled=params.getBoolean("enabled");
                    notificationMute=enabled && params.optBoolean("notificationMute");
                    microphoneState(enabled);success(id,Json.object("enabled",enabled));break;
                case "update.check":final String requestId=id;updater.check(result->success(requestId,result));break;
                case "capture.start":startCapture(id,params,false);break;
                case "capture.test":if(!BuildConfig.DEBUG)throw new IllegalArgumentException("Unknown method");startCapture(id,params,true);break;
                case "capture.sender":{
                    String session=params.getString("sessionId");
                    if(!joined||!gate.owns(session)||pendingId!=null||capture==null||!capture.ownedBy(this))
                        throw new IllegalStateException("No approved projection");
                    String peerId=params.getString("peerId");
                    if(!UUID.fromString(peerId).toString().equalsIgnoreCase(peerId))throw new IllegalArgumentException("Invalid peer");
                    JSONObject command = params.getJSONObject("command");
                    switch (command.getString("type")) {
                        case "surface":
                            if (command.isNull("rect")) clearPreview(session);
                            else {
                                if (preview == null) preview = new ScreenPreviewView(content, capture, session);
                                preview.place(command, web, fullscreen.active());
                            }
                            break;
                        case "raw":
                            long epoch = documentEpoch;
                            String request = id;
                            capture.rawDemand(session, command.getBoolean("enabled"), ok -> {
                                if (documentEpoch != epoch) return;
                                if (ok) success(request, Json.object());
                                else error(request, "capture-ended", "Screen transport unavailable");
                            });
                            return;
                        default:
                            capture.senderCommand(session,peerId,command);
                    }
                    success(id,Json.object());break;
                }
                case "capture.signal":{
                    String session=params.getString("sessionId");if(!gate.owns(session)||capture==null)throw new IllegalStateException("Stale capture session");
                    capture.signal(session,params);success(id,Json.object());break;
                }
                case "capture.stop":{
                    String session=params.getString("sessionId");
                    if(gate.owns(session))cancelCapture("stopped");
                    success(id,Json.object("sessionId",session));break;
                }
                default:error(id,"unsupported","Unknown client method");
            }
        }catch(Exception e){if(id!=null)error(id,e instanceof WebViewPictureInPicture.Failure?((WebViewPictureInPicture.Failure)e).code:e instanceof CommunicationAudioRouter.Failure?((CommunicationAudioRouter.Failure)e).code:"invalid-request",e.getMessage()==null?"Invalid request":e.getMessage());if(e instanceof CommunicationAudioRouter.Failure&&audioRoutes!=null)audioRoutes.foregroundChanged();}
    }

    private void handleSfuReceiver(String method, JSONObject params) throws org.json.JSONException {
        String peer = params.getString("peerId");
        if (!UUID.fromString(peer).toString().equals(peer)) throw new IllegalArgumentException("Invalid receiver id");
        if ("nativeReceiver.close".equals(method)) {
            if (sfuReceiver != null && sfuReceiver.id.equals(peer)) closeSfuReceiver();
            return;
        }
        if (!joined || isFinishing() || isDestroyed()) throw new IllegalStateException("Meeting is inactive");
        if ("nativeReceiver.start".equals(method)) {
            if (sfuReceiver != null) throw new IllegalStateException("A screen receiver is already active");
            SfuReceiver next = new SfuReceiver(this, peer, this::send);
            try { next.start(params); sfuReceiver = next; }
            catch (RuntimeException | org.json.JSONException ex) { next.close(); throw ex; }
            return;
        }
        if (sfuReceiver == null || !sfuReceiver.id.equals(peer)) throw new IllegalStateException("Unknown receiver");
        if ("nativeReceiver.surface".equals(method)) sfuReceiver.surface(params, content, web, fullscreen.active());
        else sfuReceiver.command(params.getJSONObject("command"));
    }

    private void closeSfuReceiver() {
        if (sfuReceiver != null) { sfuReceiver.close(); sfuReceiver = null; }
    }

    private void requestBluetoothPermission(String id){
        if(!joined||!visible)throw new CommunicationAudioRouter.Failure("denied","Request Bluetooth access from the foreground meeting");
        if(audioRoutes.bluetoothGranted()){success(id,audioRoutes.snapshot());return;}
        if(bluetoothPermissionInFlight)throw new CommunicationAudioRouter.Failure("busy","A Bluetooth permission dialog is already open");
        bluetoothPermissionRequest=id;bluetoothPermissionGeneration=audioRoutes.generation();bluetoothPermissionInFlight=true;
        Object owner=new Object();bluetoothPermissionOwner=owner;
        runtimePermissions.request(Manifest.permission.BLUETOOTH_CONNECT,owner,result->{
            if(bluetoothPermissionOwner!=owner)return;
            bluetoothPermissionOwner=null;bluetoothPermissionRequest=null;bluetoothPermissionInFlight=false;
            if(audioRoutes==null)return;
            audioRoutes.permissionResult(audioRoutes.bluetoothGranted());
            if(result!=RuntimePermissionQueue.Result.CANCELLED&&joined&&bluetoothPermissionGeneration==audioRoutes.generation()&&web!=null&&trusted(web.getUrl()))success(id,audioRoutes.snapshot());
            else error(id,"cancelled","The permission request no longer belongs to this meeting or was cancelled");
        });
    }
    private void releaseAudioRouting(){
        if(bluetoothPermissionOwner!=null){Object owner=bluetoothPermissionOwner;bluetoothPermissionOwner=null;runtimePermissions.cancel(owner);}
        bluetoothPermissionInFlight=false;
        if(bluetoothPermissionRequest!=null){error(bluetoothPermissionRequest,"cancelled","The meeting ended before Bluetooth permission completed");bluetoothPermissionRequest=null;}
        if(audioRoutes!=null)audioRoutes.meeting(false);
    }

    private void launchRuntimePermission(String permission,int requestCode){
        if(isFinishing()||isDestroyed()){runtimePermissions.complete(requestCode,new String[0],new int[0]);return;}
        if(checkSelfPermission(permission)==PackageManager.PERMISSION_GRANTED){runtimePermissions.complete(requestCode,new String[]{permission},new int[]{PackageManager.PERMISSION_GRANTED});return;}
        requestPermissions(new String[]{permission},requestCode);
    }
    private void cancelWebMicrophonePermission(){
        PermissionRequest request=microphoneRequest;microphoneRequest=null;
        if(request==null)return;
        runtimePermissions.cancel(request);
        try{request.deny();}catch(IllegalStateException ignored){/* Already cancelled by WebView. */}
    }
    private void cancelMeetingPermissions(String reason){
        closeSfuReceiver();
        // Drop all meeting owners atomically before allowing the next queued dialog.
        runtimePermissions.pause(true);
        try{cancelWebMicrophonePermission();cancelCapture(reason);releaseAudioRouting();}
        finally{runtimePermissions.pause(projectionPromptActive);}
    }

    private static int pipDimension(JSONObject params,String name)throws Exception{Object value=params.get(name);if(!(value instanceof Number))throw new IllegalArgumentException("Invalid PiP dimensions");Number number=(Number)value;int result=number.intValue();if(number.doubleValue()!=result||result<1||result>16384)throw new IllegalArgumentException("Invalid PiP dimensions");return result;}

    private void startCapture(String requestId,JSONObject params,boolean test)throws Exception{
        if(!joined&&!test)throw new IllegalStateException("Join a meeting before sharing");
        if(capture==null||!capture.ownedBy(this))throw new IllegalStateException("The capture service is starting; try again");
        if(consentSession!=null||audioPermissionSession!=null)throw new IllegalStateException("Close the previous capture permission dialog before trying again");
        String session=params.getString("sessionId");
        int rate=params.optInt("frameRate",30),width=params.optInt("width",1920),height=params.optInt("height",1080);
        if((rate!=30&&rate!=60)||width<2||height<2||width>4096||height>4096)throw new IllegalArgumentException("Invalid capture dimensions or frame rate");
        if(params.has("audio")&&!(params.get("audio") instanceof Boolean))throw new IllegalArgumentException("Invalid device audio choice");
        gate.request(session);pendingId=requestId;pendingSession=session;pendingParams=params;
        updateBusyState();
        if(test){gate.accept(session);capture.beginSynthetic(session, params.optBoolean("texturePreview"));return;}
        if(params.optBoolean("audio",false)&&Build.VERSION.SDK_INT>=29&&checkSelfPermission(Manifest.permission.RECORD_AUDIO)!=PackageManager.PERMISSION_GRANTED){
            audioPermissionSession=session;
            Object owner=new Object();audioPermissionOwner=owner;
            runtimePermissions.request(Manifest.permission.RECORD_AUDIO,owner,result->{
                if(audioPermissionOwner!=owner)return;
                audioPermissionOwner=null;audioPermissionSession=null;
                if(!gate.owns(session))return;
                if(result==RuntimePermissionQueue.Result.CANCELLED){cancelCapture("audio-permission-cancelled");return;}
                // Only an explicit denial permits video-only fallback. Empty results do not.
                requestScreenConsent(session);
            });
            return;
        }
        requestScreenConsent(session);
    }

    private void requestScreenConsent(String session){
        if(!gate.owns(session))return;
        if(!joined||web==null||!trusted(web.getUrl())||isFinishing()||isDestroyed()){cancelCapture("permission-cancelled");return;}
        consentSession=session;
        launchPendingScreenConsent();
    }
    private void launchPendingScreenConsent(){
        if(projectionPromptActive||consentSession==null||!runtimePermissions.isIdle())return;
        String session=consentSession;
        if(!gate.owns(session)){consentSession=null;return;}
        if(!joined||web==null||!trusted(web.getUrl())||isFinishing()||isDestroyed()){consentSession=null;cancelCapture("permission-cancelled");return;}
        projectionPromptActive=true;runtimePermissions.pause(true);
        try{startActivityForResult(getSystemService(MediaProjectionManager.class).createScreenCaptureIntent(),40);}
        catch(RuntimeException error){projectionPromptActive=false;consentSession=null;cancelCapture("permission-error");runtimePermissions.pause(false);}
    }

    private void cancelFileChooser(){
        ValueCallback<Uri[]> cb=fileChooserCallback;
        fileChooserCallback=null;
        if(cb!=null)try{cb.onReceiveValue(null);}catch(RuntimeException ignored){}
    }

    @Override protected void onActivityResult(int request,int result,Intent data){
        super.onActivityResult(request,result,data);
        if(request==FILE_CHOOSER_REQUEST){
            ValueCallback<Uri[]> cb=fileChooserCallback;
            fileChooserCallback=null;
            if(cb==null)return;
            Uri[] uris=null;
            if(result==RESULT_OK&&data!=null){
                ClipData clip=data.getClipData();
                if(clip!=null&&clip.getItemCount()>0){
                    uris=new Uri[clip.getItemCount()];
                    for(int i=0;i<clip.getItemCount();i++)uris[i]=clip.getItemAt(i).getUri();
                }else{
                    uris=WebChromeClient.FileChooserParams.parseResult(result,data);
                }
            }
            try{cb.onReceiveValue(uris);}catch(RuntimeException ignored){}
            return;
        }
        if(request!=40)return;
        String session=consentSession;consentSession=null;projectionPromptActive=false;
        try{
        if(session==null||!gate.owns(session))return;
        if(!joined||web==null||!trusted(web.getUrl())||isFinishing()||isDestroyed()){cancelCapture("permission-cancelled");return;}
        if(result!=RESULT_OK||data==null){cancelCapture("permission-denied");return;}
        if(!gate.accept(session)||capture==null||!capture.ownedBy(this)){cancelCapture("service-unavailable");return;}
        capture.prepare(session);
        Intent service=new Intent(this,ScreenCaptureService.class).setAction("capture").putExtra("sessionId",session).putExtra("permission",data)
            .putExtra("width",pendingParams.optInt("width",1920)).putExtra("height",pendingParams.optInt("height",1080)).putExtra("frameRate",pendingParams.optInt("frameRate",30)).putExtra("audio",pendingParams.optBoolean("audio",false))
            .putExtra("texturePreview",pendingParams.optBoolean("texturePreview",false));
        try{startForegroundService(service);}catch(Exception e){cancelCapture("service-start-failed");}
        }finally{runtimePermissions.pause(false);}
    }

    private void clearPreview(String session) {
        if (preview == null || !preview.session.equals(session)) return;
        preview.remove();
        preview = null;
    }

    private void cancelCapture(String reason){
        String session=gate.current();if(session==null)return;
        clearPreview(session);
        gate.stop(session);
        if(session.equals(audioPermissionSession)){Object owner=audioPermissionOwner;audioPermissionOwner=null;audioPermissionSession=null;runtimePermissions.cancel(owner);}
        if(session.equals(consentSession)&&!projectionPromptActive)consentSession=null;
        if(pendingId!=null&&session.equals(pendingSession)){error(pendingId,"capture-ended",reason);pendingId=null;pendingSession=null;pendingParams=null;}
        if(capture!=null&&capture.ownedBy(this))capture.stop(session,reason);
        send(Json.object("v",1,"event","capture.ended","sessionId",session,"reason",reason));
        updateBusyState();
    }
    @Override public void started(String session,JSONObject result){
        if(!gate.owns(session)){if(capture!=null&&capture.ownedBy(this))capture.stop(session,"cancelled");return;}
        if(pendingId!=null&&session.equals(pendingSession)){success(pendingId,result);pendingId=null;pendingSession=null;pendingParams=null;}
    }
    @Override public void failed(String session,String message){if(gate.owns(session)){if(pendingId!=null)error(pendingId,"capture-failed",message);pendingId=null;pendingSession=null;pendingParams=null;gate.stop(session);}}
    @Override public void event(JSONObject message){
        String session=message.optString("sessionId");
        if ("capture.ended".equals(message.optString("event"))) clearPreview(session);
        if("capture.ended".equals(message.optString("event"))){if(gate.owns(session)){gate.stop(session);if(pendingId!=null)error(pendingId,"capture-ended",message.optString("reason"));pendingId=null;pendingSession=null;pendingParams=null;}updateBusyState();}
        send(message);
    }
    private void success(String id,JSONObject result){send(Json.object("v",1,"id",id,"ok",true,"result",result));}
    private void error(String id,String code,String message){send(Json.object("v",1,"id",id,"ok",false,"error",Json.object("code",code,"message",message)));}
    private void send(JSONObject message){if(reply!=null&&web!=null&&trusted(web.getUrl())&&WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER))try{reply.postMessage(message.toString());}catch(IllegalStateException ignored){/* The owning document was destroyed during navigation. */}}

    @Override public void onRequestPermissionsResult(int request,String[] permissions,int[] results){super.onRequestPermissionsResult(request,permissions,results);runtimePermissions.complete(request,permissions,results);}
    @Override protected void onResume(){super.onResume();visible=true;if(audioRoutes!=null)audioRoutes.foregroundChanged();if(pictureInPicture!=null)pictureInPicture.resumed();if(microphoneEnabled&&joined&&checkSelfPermission(Manifest.permission.RECORD_AUDIO)==PackageManager.PERMISSION_GRANTED)try{microphoneState(true);}catch(RuntimeException error){Toast.makeText(this,"The microphone could not stay active in the background",Toast.LENGTH_LONG).show();}updateBusyState();updateTimer.removeCallbacks(periodicUpdate);updateTimer.post(periodicUpdate);}
    @Override protected void onPause(){visible=false;if(audioRoutes!=null)audioRoutes.foregroundChanged();updateTimer.removeCallbacks(periodicUpdate);updateBusyState();super.onPause();}
    @Override protected void onStart() {
        super.onStart();
        if (capture != null) capture.activityVisible(this, true);
    }
    @Override protected void onStop() {
        if (capture != null) capture.activityVisible(this, false);
        if (pictureInPicture != null) pictureInPicture.stopped();
        // Login and logout change HttpOnly cookies without a page navigation.
        // Finish WebView's pending writes before Android can reclaim this stopped process.
        if (web != null) CookieManager.getInstance().flush();
        super.onStop();
    }
    @Override public void onConfigurationChanged(android.content.res.Configuration configuration){super.onConfigurationChanged(configuration);if(fullscreen!=null)fullscreen.reapply();}
    @Override public void onWindowFocusChanged(boolean focused){super.onWindowFocusChanged(focused);if(focused&&fullscreen!=null)fullscreen.reapply();}
    @Override public void onPictureInPictureModeChanged(boolean active,android.content.res.Configuration configuration){super.onPictureInPictureModeChanged(active,configuration);if(pictureInPicture!=null)pictureInPicture.modeChanged(active);updateBusyState();}
    private boolean backPending;
    private void handleBack() {
        if (backPending || isFinishing() || isDestroyed()) return;
        if (web == null || !trusted(web.getUrl())) { handleRootBack(); return; }
        backPending = true;
        // Let the foreground UI dismiss one layer. WebView history can contain
        // old meeting links and must never decide which session to open.
        web.evaluateJavascript("window.dispatchEvent(new Event('babagan:back',{cancelable:true}))", result -> {
            backPending = false;
            if (isFinishing() || isDestroyed() || !visible || "false".equals(result)) return;
            handleRootBack();
        });
    }
    private void handleRootBack() {
        if (fullscreen != null && fullscreen.exit()) return;
        if (joined) {
            boolean zh = "zh".equals(Locale.getDefault().getLanguage());
            new AlertDialog.Builder(this)
                .setMessage(zh ? "离开会议并关闭 Babagan？" : "Leave the meeting and close Babagan?")
                .setPositiveButton(zh ? "离开" : "Leave", (dialog, which) -> finish())
                .setNegativeButton(zh ? "继续会议" : "Stay", null).show();
        } else {
            moveTaskToBack(true);
        }
    }
    // API 33+ uses the registered predictive-back callback above; retain this only for API 26–32.
    @android.annotation.SuppressLint("GestureBackNavigation") @Override public void onBackPressed(){handleBack();}
    @Override protected void onDestroy(){closeSfuReceiver();updateTimer.removeCallbacks(periodicUpdate);runtimePermissions.close();cancelFileChooser();if(!ownsActivity){super.onDestroy();return;}if(appNetwork!=null)appNetwork.removeListener(networkListener);if(p2p!=null)p2p.close();if(transportVerifier!=null)transportVerifier.close();cancelWebMicrophonePermission();releaseAudioRouting();if(audioRoutes!=null)audioRoutes.close();if(pictureInPicture!=null)pictureInPicture.destroy();if(fullscreen!=null)fullscreen.destroy();if(Build.VERSION.SDK_INT>=33&&backCallback!=null)getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback(backCallback);if(active.get()==this)active.clear();MicrophoneService.disable(this);cancelCapture("app-closed");if(capture!=null)capture.detachListener(this);if(bound)unbindService(connection);if(updater!=null)updater.close();if(web!=null){web.stopLoading();web.destroy();web=null;}super.onDestroy();}
}
