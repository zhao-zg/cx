package com.tehui.offline;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.media.MediaPlayer;
import android.media.PlaybackParams;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;

import com.getcapacitor.JSObject;

import java.io.File;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * TTSForegroundService — Android Foreground Service for background-safe TTS.
 *
 * Protects against background kill via:
 *   1. Foreground Service + persistent notification
 *   2. PARTIAL_WAKE_LOCK (keeps CPU awake so TTS callbacks fire on schedule)
 *   3. AudioFocus management
 *
 * Communication with NativeTTSPlugin:
 *   JS  → Service  : startForegroundService(Intent) with ACTION_SPEAK / STOP / PAUSE / RESUME
 *   Service → Plugin: static volatile Listener callback
 */
public class TTSForegroundService extends Service {

    // ── Intent Actions ────────────────────────────────────────────────────
    public static final String ACTION_SPEAK    = "com.tehui.tts.SPEAK";
    public static final String ACTION_STOP     = "com.tehui.tts.STOP";
    public static final String ACTION_PAUSE    = "com.tehui.tts.PAUSE";
    public static final String ACTION_RESUME   = "com.tehui.tts.RESUME";
    public static final String ACTION_SET_RATE = "com.tehui.tts.SET_RATE"; // 仅更新倍率，不重启播放
    public static final String ACTION_PRE_SPEAK = "com.tehui.tts.PRE_SPEAK"; // 预合成首 chunk，加速首次播放
    public static final String ACTION_WARMUP   = "com.tehui.tts.WARMUP";   // 仅启动 Service + 初始化 TTS 引擎

    // ── Callback interface (set by NativeTTSPlugin) ───────────────────────
    public interface Listener {
        void onFinished();
        void onError(String message);
        /** Called after each chunk completes; charsDone / totalChars gives accurate progress. */
        void onProgress(int charsDone, int totalChars);
        /** Called every ~100 ms while playing; posMs/totalMs are absolute positions in full text,
         *  charsDone is the real-time character progress based on MediaPlayer playback position. */
        default void onPosition(long posMs, long totalMs, int charsDone) {}
        /** 性能诊断日志，桥接到 DevTools console.log */
        default void onLog(String msg) {}
    }
    public static volatile Listener listener = null;

    /**
     * STOP 完成回调（独立于 speak listener）。
     * handleStop() 完成引擎清理后，在主线程调用此 Runnable 通知 Plugin。
     * Plugin 通过此回调发送 ttsStopped 事件到 JS，JS 收到后再安全启动 preSynthesize。
     */
    public static volatile Runnable onServiceStopped = null;

    /** 发送诊断日志到 JS DevTools（通过 Listener.onLog） */
    private static void emitLog(String msg) {
        Listener cb = listener;
        if (cb != null) cb.onLog(msg);
    }

    /**
     * ★ 通知 JS 同步播放状态（stop/pause/resume）。
     * 通知栏/锁屏控件直接走 Java 侧 handleStop/handlePause/handleResume，
     * JS 端不知道状态已变，导致回到 APP 后 UI 不一致。
     * 通过 NativeTTSPlugin 的 notifyListeners 发送 ttsStateChanged 事件，
     * JS 端收到后同步 state 变量和 UI。
     */
    private static void emitStateChanged(String state) {
        try {
            NativeTTSPlugin pluginInstance = NativeTTSPlugin.getStaticInstance();
            if (pluginInstance != null) {
                JSObject data = new JSObject();
                data.put("state", state);
                pluginInstance.emitEvent("ttsStateChanged", data);
            }
        } catch (Exception ignored) {}
    }

    // ── Constants ─────────────────────────────────────────────────────────
    private static final String CHANNEL_ID = "cx_tts_channel";
    private static final int    NOTIF_ID   = 8001;
    private static final int    CHUNK_SIZE = 200;   // chars per chunk

    // ★ 当前 Service 实例引用：供 NativeTTSPlugin.checkEngine 读取运行中的状态（降级标志等）
    private static volatile TTSForegroundService sInstance = null;

    // ── TTS ───────────────────────────────────────────────────────────────
    private volatile TextToSpeech tts;  // volatile: 后台线程(UtteranceProgressListener)需要可见性
    private volatile boolean      ttsReady      = false;
    private int                   ttsInitRetries = 0;  // TTS 初始化重试计数
    private static final int      MAX_TTS_RETRIES = 3;
    private static final long[]   TTS_RETRY_DELAYS = {500, 1000, 2000}; // 指数退避（ms）
    private volatile boolean      ttsInitFailed  = false; // 所有重试均失败后置 true

    // ★ 静态 TTS 实例：跨 Service 生命周期复用，避免重复绑定系统 TTS 服务（耗时 3-8s）。
    //   由 MainActivity.onCreate() 提前创建，Service 启动时直接复用。
    public static volatile TextToSpeech sStaticTts  = null;
    public static volatile boolean      sStaticTtsReady = false;

    /** 在 Activity 创建时调用，提前绑定 TTS 引擎。 */
    public static void prewarmTts(android.content.Context context) {
        if (sStaticTts != null) return;
        sStaticTts = new TextToSpeech(context.getApplicationContext(), status -> {
            sStaticTtsReady = (status == TextToSpeech.SUCCESS);
            android.util.Log.i("TTSFgSvc", "prewarmTts callback: status=" + status
                    + " ready=" + sStaticTtsReady);
        });
        android.util.Log.i("TTSFgSvc", "prewarmTts: TextToSpeech CREATED");
    }

    // ── Playback State ────────────────────────────────────────────────────
    private final List<String>  chunks     = new ArrayList<>();
    private volatile int        chunkIndex = 0;
    private volatile boolean    isPaused     = false;
    private volatile boolean    pausedByUser = false; // true=用户手动暂停，false=系统失焦自动暂停
    // ★ 默认 true：Service 新建时处于 idle 状态。
    //   handlePreSpeak 守卫依赖此值判断是否可预合成（!isStopped 才跳过）。
    //   若为 false，新建 Service 会误判为"正在播放"导致预合成被跳过。
    private volatile boolean    isStopped  = true;
    private volatile boolean    isPreSynthesis = false; // true = 预合成模式（页面加载时预生成首 chunk，不播放）
    /** 预合成已请求但 doSynthesizeChunk 尚未在 ttsHandler 上开始。
     *  handlePreSpeak 设置 true，doSynthesizeChunk 开头清 false。
     *  handleSpeak 检测到此标志时不递增 speakGen，避免取消正在排队的预合成。 */
    private volatile boolean    preSpeakPending = false;
    private volatile boolean    loopEnabled = false; // 循环播放开关，由 JS speak() 的 loop 参数控制
    private volatile int        speakGen   = 0;   // generation counter for stale-callback guard
    private float               playRate   = 1.0f;
    private String              playLang   = "zh-CN";
    private int                 totalTextLength = 0; // set in handleSpeak; used for progress
    private long                chunkStartPositionMs = 0; // 当前 chunk 开始时的媒体位置（ms）
    private long                currentChunkActualDurationMs = 0; // 当前 chunk 音频实际时长（ms，来自 MediaPlayer.getDuration）
    private long                sliceStartPositionMs  = 0; // seek 点偏移，从 JS 传入的 startSecs * 1000
    private long                fullTotalDurationMs   = 0; // 全文稿总时长，从 JS 的 totalSecs * 1000
    private String              playTitle            = "";  // 锁屏/通知栏标题（篇章）
    private String              playArtist           = "";  // 锁屏/通知栏副标题（训练名）
    private Bitmap              appIconBitmap        = null; // APP 图标，缓存避免重复解码

    // 定期向 JS 推送播放位置，保持 APP 内进度条与 MediaSession 同步
    private volatile Runnable   positionRunnable     = null;
    // 自然播放结束后延迟销毁 Service 的 Runnable；循环播放时在宽限期内取消，避免 TTS 反复初始化
    private volatile Runnable   _pendingStop         = null;

    // ── MediaPlayer（synthesizeToFile → MediaPlayer + PlaybackParams 变速）───────
    private MediaPlayer         mediaPlayer          = null;
    // N+1 预生成：播放 chunk N 期间提前合成 chunk N+1，消除 chunk 间停顿
    private volatile File       nextTempFile         = null;  // 预合成完成的下一 chunk 文件
    private volatile int        synthForChunk        = -1;    // 正在合成哪个 chunk（-1 = 无）
    private volatile long       synthStartTimeMs     = 0;     // 合成开始时间戳（用于日志计时）

    // ── Direct-speak mode (speak() fallback when synthesizeToFile fails) ──
    private volatile boolean    useSpeakDirect       = false;  // true = 使用 speak() 直接播放（降级模式）
    private static final int    MAX_SYNTH_FAILURES   = 2;      // 连续 N 次合成失败后切换到 speak() 模式
    private int                 synthFailureCount    = 0;      // 当前会话连续合成失败计数
    private int                 directSpeakCharsDone = 0;      // speak 模式已完成 chunk 的累计字符数
    private volatile boolean    directChunkStarted    = false;  // speak 模式当前 chunk 是否已收到 onStart
    private volatile long       directChunkStartWallMs = 0;     // speak 模式当前 chunk 开始播放的墙钟时间戳

    // ── 单块失败重试（禁止静默跳过整块）──────────────────────────────────────
    // 合成/直读失败时先重试当前块；仅重试耗尽后才切直读降级或明确报错，
    // 不再用 onChunkPlaybackComplete() 直接推进（那会整块漏读）。
    private static final int MAX_CHUNK_RETRIES = 2; // 每块额外重试次数
    private volatile int synthRetryIdx = -1;
    private volatile int synthRetryCount = 0;
    private volatile int directRetryIdx = -1;
    private volatile int directRetryCount = 0;
    private volatile int directAttemptSeq = 0;
    private volatile String activeDirectUid = null;

    // ── 播放看门狗（假出声修复）──────────────────────────────────────────────
    // 直读 speak() 被引擎接受但既不 onStart 也不 onDone（假成功）：等待
    // DIRECT_START_TIMEOUT_MS 后回传错误，让 JS 立刻拿到明确失败原因，而不用拖到 JS 侧 20s 超时。
    private static final long DIRECT_START_TIMEOUT_MS = 7000;
    // synthesizeToFile → MediaPlayer.start() 后位置长期停在 0：音频并未真正播放。
    private static final long MEDIA_START_TIMEOUT_MS = 4000;
    // 最近一次 speak 的播放方式（静态、跨 Service 销毁保留）：诊断 checkEngine 读取。
    // 旧实现只读运行中实例，超时 stop 后 Service 已销毁 → 诊断误报「直读模式 否」。
    private static volatile boolean sLastSpeakDirect   = false;
    private static volatile boolean sLastDirectStarted = false;
    private volatile int        playToken = 0;   // 每次启动/恢复 MediaPlayer 递增，作废旧的停滞看门狗

    // ── HarmonyOS / Huawei device detection ─────────────────────────────────
    private static volatile Boolean sIsHarmonyDevice = null;   // 缓存检测结果（null=未检测）

    /** 检测当前设备是否为华为/鸿蒙系统。
     *  华为 TTS 引擎 synthesizeToFile() 可能返回 SUCCESS 但写入空 WAV，
     *  需要更激进的降级策略。 */
    public static boolean isHarmonyDevice() {
        if (sIsHarmonyDevice != null) return sIsHarmonyDevice;
        boolean isHarmony = false;
        // 1. 品牌/制造商检测
        String manufacturer = Build.MANUFACTURER;
        String brand = Build.BRAND;
        if (manufacturer != null && manufacturer.toLowerCase(Locale.ROOT).contains("huawei")) isHarmony = true;
        if (!isHarmony && brand != null && brand.toLowerCase(Locale.ROOT).contains("huawei")) isHarmony = true;
        if (!isHarmony && brand != null && brand.toLowerCase(Locale.ROOT).contains("honor")) isHarmony = true;
        // 2. 鸿蒙系统属性检测
        if (!isHarmony) {
            try {
                String harmonyVer = System.getProperty("hw.sc.build.version.incremental", "");
                if (!harmonyVer.isEmpty()) isHarmony = true;
            } catch (Exception ignored) {}
        }
        if (!isHarmony) {
            try {
                Class<?> clazz = Class.forName("com.huawei.system.BuildEx");
                isHarmony = true; // 存在华为扩展类即认为是华为系统
            } catch (ClassNotFoundException ignored) {}
        }
        sIsHarmonyDevice = isHarmony;
        android.util.Log.i("TTSFgSvc", "isHarmonyDevice=" + isHarmony
                + " manufacturer=" + manufacturer + " brand=" + brand);
        return isHarmony;
    }

    /** 获取当前会话的合成失败上限：鸿蒙设备为 1（更快降级），其他设备为 2。 */
    private int getMaxSynthFailures() {
        return isHarmonyDevice() ? 1 : MAX_SYNTH_FAILURES;
    }

    /** 供 NativeTTSPlugin.checkEngine 读取 Service 实例的 tts（若存在）。 */
    public static TextToSpeech getServiceTts() {
        try {
            TTSForegroundService inst = getInstance();
            return inst != null ? inst.tts : null;
        } catch (Exception ignored) { return null; }
    }

    /** 是否已切到 speak() 直读降级模式（当前或最近一次会话）。 */
    public static boolean isSpeakDirectMode() {
        try {
            TTSForegroundService inst = getInstance();
            return inst != null ? inst.useSpeakDirect : sLastSpeakDirect;
        } catch (Exception ignored) { return sLastSpeakDirect; }
    }

    /** 本次直读是否真正收到过引擎 onStart（false = 引擎接受 speak() 但未开始朗读）。 */
    public static boolean isDirectSpeakStarted() {
        try {
            TTSForegroundService inst = getInstance();
            if (inst != null && inst.useSpeakDirect) return inst.directChunkStarted;
        } catch (Exception ignored) {}
        return sLastDirectStarted;
    }

    /** 鸿蒙诊断信息：是否鸿蒙 + 合成失败上限（供 checkEngine 汇总）。 */
    public static String getHarmonyInfo() {
        return "isHarmony=" + isHarmonyDevice() + ", maxSynthFailures=" + getMaxSynthFailuresStatic();
    }

    private static int getMaxSynthFailuresStatic() {
        return isHarmonyDevice() ? 1 : 2;
    }

    private static TTSForegroundService getInstance() {
        try {
            TTSForegroundService inst = sInstance;
            return inst;
        } catch (Exception ignored) { return null; }
    }

    /**
     * 插件直调入口：不经 startService 分发控制指令（STOP/PAUSE/RESUME/SET_RATE）。
     *
     * 背景：app 退后台后 Android 12+ 禁止 startService/startForegroundService
     * （BackgroundServiceStartNotAllowedException），而 JS 在 visibilitychange
     * /页面清理时仍会调 NativeTTS.stop()，旧路径直接崩溃。
     *
     * 语义：这些指令只对运行中的服务有意义——
     *   - 实例活着：post 到主线程执行对应 handle 方法（与通知栏 MediaSession
     *     回调完全同一线程模型，onStartCommand 也在主线程分发）；
     *   - 实例不存在（服务已销毁）：指令本身是空操作，返回 false 由调用方
     *     决定补偿行为（如直接触发 onServiceStopped 通知）。
     *
     * @return true=已分发给运行中的实例；false=服务未运行，未执行任何操作
     */
    public static boolean dispatchFromPlugin(String action) {
        final TTSForegroundService inst = getInstance();
        if (inst == null || inst.mainHandler == null) return false;
        final String a = action == null ? "" : action;
        inst.mainHandler.post(() -> {
            try {
                switch (a) {
                    case ACTION_STOP:   inst.handleStop();   break;
                    case ACTION_PAUSE:  inst.handlePause();  break;
                    case ACTION_RESUME: inst.handleResume(); break;
                    default: break; // SET_RATE/SPEAK 等带数据指令仍走 Intent（需 extras）
                }
            } catch (Throwable t) {
                android.util.Log.w("TTSFgSvc", "dispatchFromPlugin " + a + " error: " + t);
            }
        });
        return true;
    }

    // ── System Resources ──────────────────────────────────────────────────
    private AudioManager                          audioManager;
    private AudioFocusRequest                     audioFocusRequest; // API 26+
    private AudioManager.OnAudioFocusChangeListener audioFocusListener;
    private PowerManager.WakeLock                 wakeLock;
    private MediaSession                            mediaSession;
    private Handler                               mainHandler;
    // 专用播放派发线程：息屏后主线程被 Doze 节流，chunk 间切换会被挂起；
    // 独立的 THREAD_PRIORITY_AUDIO 线程不受影响，配合 WakeLock 可持续播放。
    private HandlerThread                         ttsHandlerThread;
    private Handler                               ttsHandler;

    // ═══════════════════════════════════════════════════════════════════════
    // Lifecycle
    // ═══════════════════════════════════════════════════════════════════════

    @Override
    public void onCreate() {
        super.onCreate();
        sInstance = this;
        mainHandler = new Handler(Looper.getMainLooper());
        ttsHandlerThread = new HandlerThread("CXTTSWorker", android.os.Process.THREAD_PRIORITY_AUDIO);
        ttsHandlerThread.start();
        ttsHandler = new Handler(ttsHandlerThread.getLooper());
        createNotificationChannel();

        // 解码 APP 图标，供通知栏大图和锁屏封面使用
        try {
            appIconBitmap = BitmapFactory.decodeResource(getResources(), R.mipmap.ic_launcher);
        } catch (Exception ignored) {}

        // WakeLock: prevents Android from throttling CPU / deferring callbacks
        PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        if (pm != null) {
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "CX:TTSWakeLock");
        }

        // MediaSession: 向系统声明这是媒体播放器。
        // 国产 ROM（MIUI/EMUI/ColorOS）看到 MediaSession 处于 active 状态，
        // 就不会将其当作普通后台服务杀掉。
        // 使用框架内置 API（API 21+），无需额外依赖。
        // ★ 保活由 FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK 保障（onStartCommand 顶部），
        //   MediaSession 仅在播放时激活，避免锁屏显示无效媒体控件。
        mediaSession = new MediaSession(this, "CXTTSSession");
        mediaSession.setFlags(
            MediaSession.FLAG_HANDLES_MEDIA_BUTTONS |
            MediaSession.FLAG_HANDLES_TRANSPORT_CONTROLS);
        // ★ 延迟激活：不在 onCreate 立即 setActive(true)，避免 warmup/pre-synthesis
        //   阶段在锁屏显示无效的媒体控件。激活时机移至 handleSpeak/handleResume。

        // ★ 最早调用 startForeground()：在 onCreate() 阶段就满足要求。
        // OnePlus/ColorOS 等 ROM 会激进延迟服务调度，导致 5 秒计时器在
        // onStartCommand() 被调用前就到期。这里是防止崩溃的最早时机。
        Notification earlyNotif = buildNotification(false);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIF_ID, earlyNotif, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
        } else {
            startForeground(NOTIF_ID, earlyNotif);
        }

        // Callback: 处理锁屏/通知栏媒体控件的点击事件（播放/暂停/停止/拖动进度条）
        mediaSession.setCallback(new MediaSession.Callback() {
            @Override public void onPlay()  { mainHandler.post(() -> handleResume()); }
            @Override public void onPause()  { mainHandler.post(() -> handlePause()); }
            @Override public void onStop()   { mainHandler.post(() -> handleStop()); }
        });
        initTts();
    }

    /** 初始化 TTS 引擎，失败时最多重试 MAX_TTS_RETRIES 次。
     *  始终使用静态实例（sStaticTts），跨 Service 生命周期复用，避免重复绑定。 */
    private void initTts() {
        ttsInitFailed = false;
        emitLog("initTts: sStaticTts=" + (sStaticTts != null) + ", ready=" + sStaticTtsReady);

        // ★ 如果静态实例已就绪，直接复用
        if (sStaticTts != null && sStaticTtsReady) {
            tts = sStaticTts;
            ttsReady = true;
            ttsInitRetries = 0;
            sStaticTts.setOnUtteranceProgressListener(buildUtteranceListener());
            android.util.Log.i("TTSFgSvc", "initTts: REUSED ready static TTS");
            emitLog("initTts: reused ready TTS");
            if (!chunks.isEmpty() && !isStopped && !isPaused) {
                playChunkOnly();
            } else if (!chunks.isEmpty() && isStopped && chunkIndex == 0 && synthForChunk == -1) {
                doSynthesizeChunk(0);
            }
            return;
        }

        // ★ 静态实例不存在，创建新的静态实例（不用 Service 本地实例）
        if (sStaticTts == null) {
            sStaticTtsReady = false;
            sStaticTts = new TextToSpeech(getApplicationContext(), status -> {
                sStaticTtsReady = (status == TextToSpeech.SUCCESS);
                android.util.Log.i("TTSFgSvc", "static TTS callback: status=" + status
                        + " ready=" + sStaticTtsReady);
            });
            android.util.Log.i("TTSFgSvc", "initTts: created NEW static TTS");
        }
        tts = sStaticTts;

        // 轮询等待引擎就绪（最多 15 秒）
        final int gen = speakGen;
        final long startTime = System.currentTimeMillis();
        Runnable[] pollRef = new Runnable[1];
        pollRef[0] = () -> {
            if (speakGen != gen) return;
            if (sStaticTtsReady) {
                ttsReady = true;
                ttsInitRetries = 0;
                sStaticTts.setOnUtteranceProgressListener(buildUtteranceListener());
                long waited = System.currentTimeMillis() - startTime;
                android.util.Log.i("TTSFgSvc", "initTts: static TTS READY after " + waited + "ms"
                        + ", chunks=" + chunks.size() + ", stopped=" + isStopped);
                emitLog("initTts: TTS ready after " + waited + "ms");
                if (!chunks.isEmpty() && !isStopped && !isPaused) {
                    playChunkOnly();
                } else if (!chunks.isEmpty() && isStopped && chunkIndex == 0 && synthForChunk == -1) {
                    doSynthesizeChunk(0);
                }
            } else if (System.currentTimeMillis() - startTime < 15000) {
                mainHandler.postDelayed(pollRef[0], 200);
            } else {
                // 超时：销毁静态实例，回退到普通初始化
                android.util.Log.w("TTSFgSvc", "initTts: static TTS timeout (15s)");
                emitLog("initTts: timeout, fallback");
                try { sStaticTts.shutdown(); } catch (Exception ignored) {}
                sStaticTts = null;
                sStaticTtsReady = false;
                tts = null;
                initTtsFallback();
            }
        };
        mainHandler.post(pollRef[0]);
    }

    /** 回退初始化：创建 Service 本地 TTS 实例（非静态，不跨生命周期复用）。 */
    private void initTtsFallback() {
        tts = new TextToSpeech(this, status -> {
            if (status == TextToSpeech.SUCCESS) {
                ttsInitRetries = 0;
                ttsReady = true;
                ttsInitFailed = false;
                // 仅在确认初始化成功后才设置 UtteranceProgressListener，
                // 避免在 retry 过程中对已作废的 tts 实例设置监听器。
                TextToSpeech ready = tts;
                if (ready != null) {
                    ready.setOnUtteranceProgressListener(buildUtteranceListener());
                }
                android.util.Log.i("TTSFgSvc", "TTS init OK, chunks=" + chunks.size()
                        + ", isStopped=" + isStopped + ", synthForChunk=" + synthForChunk);
                emitLog("TTS init OK, chunks=" + chunks.size() + ", stopped=" + isStopped);
                // If a speak/pre-speak request arrived before init completed, start now
                if (!chunks.isEmpty() && !isStopped && !isPaused) {
                    playChunkOnly();
                } else if (!chunks.isEmpty() && isStopped && chunkIndex == 0 && synthForChunk == -1) {
                    // 预合成模式：TTS 初始化完成后，chunks 已由 handlePreSpeak 设好，
                    // isStopped=true 表示尚未正式播放 → 启动首 chunk 预合成
                    doSynthesizeChunk(0);
                }
            } else {
                // OxygenOS/MIUI 上 TTS 引擎首次初始化偶发 ERROR，稍后重试通常成功
                ttsInitRetries++;
                android.util.Log.w("TTSFgSvc", "TTS init failed, retry " + ttsInitRetries + "/" + MAX_TTS_RETRIES);
                if (ttsInitRetries < MAX_TTS_RETRIES) {
                    TextToSpeech old = tts;
                    tts = null;
                    try { if (old != null) old.shutdown(); } catch (Exception ignored) {}
                    long delay = TTS_RETRY_DELAYS[Math.min(ttsInitRetries - 1, TTS_RETRY_DELAYS.length - 1)];
                    android.util.Log.w("TTSFgSvc", "retrying in " + delay + "ms");
                    mainHandler.postDelayed(() -> {
                        if (!isStopped) initTtsFallback();
                    }, delay);
                } else {
                    ttsInitFailed = true;
                    notifyError("TTS 初始化失败，请检查系统语音引擎");
                }
            }
        });
    }

    /** 构建 UtteranceProgressListener（拆出以便 initTts 成功后单独设置）。 */
    private UtteranceProgressListener buildUtteranceListener() {
        return new UtteranceProgressListener() {
            @Override
            public void onStart(String utteranceId) {
                if (!isDirectUid(utteranceId)) return;
                if (!utteranceId.equals(activeDirectUid)) return;
                if (parseGen(utteranceId) != speakGen || parseChunk(utteranceId) != chunkIndex) return;
                if (isStopped || isPaused) return;
                directChunkStarted = true;
                sLastDirectStarted = true;
                directChunkStartWallMs = System.currentTimeMillis();
                // speak() 模式：音频开始播放，启动位置广播
                mainHandler.post(() -> {
                    if (!isStopped && !isPaused) {
                        startPositionBroadcast();
                        updatePlaybackState(true);
                    }
                });
            }

            @Override
            public void onDone(String utteranceId) {
                if (isDirectUid(utteranceId)) {
                    // ── speak() 直读模式：onDone = 本节音频播放完毕 ──
                    if (!utteranceId.equals(activeDirectUid)) return; // 旧尝试/旧 gen 回调作废
                    activeDirectUid = null;
                    int gen = parseGen(utteranceId);
                    int chunk = parseChunk(utteranceId);
                    if (gen != speakGen || chunk != chunkIndex || isStopped || isPaused) return;
                    mainHandler.post(() -> {
                        if (speakGen != gen || isStopped || isPaused || chunkIndex != chunk) return;
                        onDirectSpeakChunkDone(gen);
                    });
                    return;
                }
                // ── synthesizeToFile 模式：onDone = 文件写入完毕 ──
                int gen = parseGen(utteranceId);
                int chunkOfUid = parseChunk(utteranceId);
                File tempFile = new File(getCacheDir(), "tts_" + utteranceId + ".wav");
                // 已切到直读降级：忽略在途合成回调（否则会被误当成直读块完成而跳块）
                if (useSpeakDirect) {
                    deleteTempFile(tempFile);
                    return;
                }
                final boolean wasPreSynth = isPreSynthesis;
                // 过期 generation/已停止（非预合成）/暂停：作废本次合成结果
                if (gen != speakGen || (isStopped && !wasPreSynth) || isPaused) {
                    // ★ 不删除可能是有效预合成的文件：
                    //   handleSpeak 可能在 onDone 之前运行，设 isPreSynthesis=false，
                    //   但文件仍是 handleSpeak 的 playChunkOnly 需要的有效预合成文件。
                    if (chunkOfUid == 0 && gen == speakGen - 1) {
                        android.util.Log.i("TTSFgSvc", "onDone: keeping pre-synth file " + tempFile.getName());
                        emitLog("onDone: keeping pre-synth " + tempFile.getName());
                    } else {
                        deleteTempFile(tempFile);
                    }
                    return;
                }
                // ★ WAV 文件大小验证：空文件/仅 WAV header 视为合成失败，重试本块而非跳过
                long fileSize = tempFile.length();
                if (fileSize <= 44) {
                    android.util.Log.w("TTSFgSvc", "onDone: WAV file INVALID (size=" + fileSize
                            + ") for chunk " + chunkOfUid + " — treating as synth failure");
                    emitLog("onDone: WAV invalid size=" + fileSize + " chunk" + chunkOfUid);
                    deleteTempFile(tempFile);
                    synthFailureCount++;
                    handleSynthChunkFailure(chunkOfUid, gen, "empty WAV size=" + fileSize);
                    return;
                }
                // 文件有效，重置连续失败计数与块重试计数
                synthFailureCount = 0;
                resetSynthRetryIf(chunkOfUid);

                final int capturedGen = gen;
                final File capturedFile = tempFile;
                long _synthMs = System.currentTimeMillis() - synthStartTimeMs;
                android.util.Log.i("TTSFgSvc", "onDone: synth chunk " + chunkOfUid + " took " + _synthMs + "ms");
                emitLog("synth chunk" + chunkOfUid + "=" + _synthMs + "ms");
                mainHandler.post(() -> {
                    long _postMs = System.currentTimeMillis();
                    if (wasPreSynth) {
                        // 预合成完成：文件已写入缓存目录，不启动播放，等待 handleSpeak 复用
                        synthForChunk = -1;
                        android.util.Log.i("TTSFgSvc", "pre-synth chunk " + chunkOfUid + " ready (" + _synthMs + "ms)");
                        emitLog("pre-synth chunk" + chunkOfUid + " ready (" + _synthMs + "ms)");
                        return;
                    }
                    if (speakGen != capturedGen || isStopped || isPaused) {
                        deleteTempFile(capturedFile);
                        return;
                    }
                    if (chunkOfUid == chunkIndex) {
                        android.util.Log.i("TTSFgSvc", "onDone→startMediaPlayer: synthMs=" + _synthMs
                                + ", postWaitMs=" + (System.currentTimeMillis() - _postMs));
                        emitLog("onDone→play: synth=" + _synthMs + "ms, postWait=" + (System.currentTimeMillis() - _postMs) + "ms");
                        startMediaPlayer(capturedFile, capturedGen);
                    } else if (chunkOfUid == chunkIndex + 1) {
                        deleteTempFile(nextTempFile);
                        nextTempFile = capturedFile;
                    } else {
                        deleteTempFile(capturedFile);
                    }
                });
            }

            @Override
            @SuppressWarnings("deprecation")
            public void onError(String utteranceId) {
                if (isDirectUid(utteranceId)) {
                    // speak() 直读模式：丢弃引擎报错并重试当前块（不静默跳过）
                    if (!utteranceId.equals(activeDirectUid)) return; // 旧尝试/旧 gen 回调作废
                    activeDirectUid = null;
                    int gen = parseGen(utteranceId);
                    int chunk = parseChunk(utteranceId);
                    if (gen != speakGen || chunk != chunkIndex || isStopped || isPaused) return;
                    handleDirectChunkFailure(gen);
                    return;
                }
                // synthesizeToFile 模式：合成失败，清理文件并重试本块（当前块或预合成下一块）
                int gen = parseGen(utteranceId);
                int chunkOfUid = parseChunk(utteranceId);
                File tempFile = new File(getCacheDir(), "tts_" + utteranceId + ".wav");
                deleteTempFile(tempFile); // 合成失败，文件可能不完整
                if (gen != speakGen) return;
                if (useSpeakDirect) return; // 已切直读，忽略在途合成错误回调
                final boolean wasPreSynthOnError = isPreSynthesis;
                if (isPaused || (isStopped && !wasPreSynthOnError)) return;
                if (chunkOfUid != chunkIndex && chunkOfUid != chunkIndex + 1 && !wasPreSynthOnError) return;
                handleSynthChunkFailure(chunkOfUid, gen, "onError");
            }
        };
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Chunk failure retry / mode switch
    // ═══════════════════════════════════════════════════════════════════════

    /** 直读 utteranceId 以 "d" 开头（合成块为 "g"），用于隔离两种模式的回调。 */
    private static boolean isDirectUid(String uid) {
        return uid != null && uid.length() >= 3 && uid.charAt(0) == 'd';
    }

    /** 仅当失败块正是当前重试跟踪块时清零，避免旧块清除新块计数。 */
    private void resetSynthRetryIf(final int idx) {
        if (ttsHandler != null && Looper.myLooper() != ttsHandler.getLooper()) {
            // 统一回到 ttsHandler 线程修改重试状态，避免与失败处理任务竞态
            ttsHandler.post(() -> resetSynthRetryIfOnHandler(idx));
            return;
        }
        resetSynthRetryIfOnHandler(idx);
    }

    private void resetSynthRetryIfOnHandler(int idx) {
        if (synthRetryIdx == idx) {
            synthRetryIdx = -1;
            synthRetryCount = 0;
        }
    }

    /**
     * 合成失败统一入口：按块重试（最多 MAX_CHUNK_RETRIES 轮），
     * 重试耗尽后：
     *   - 当前块 → 切到 speak() 直读降级继续同一块；
     *   - 预合成下一块 → 清干净让当前块播完后自然重新合成；
     *   - 预合成模式 → 放弃，等 handleSpeak 正常播放时重新合成。
     * 任何路径都不再调用 onChunkPlaybackComplete() 跳过整块。
     */
    private void handleSynthChunkFailure(final int idx, final int gen, final String reason) {
        if (ttsHandler == null) return;
        Runnable task = () -> {
            if (speakGen != gen) return; // 旧 generation 任务不得改动新会话状态
            if (isPaused || (isStopped && !isPreSynthesis)) {
                if (synthForChunk == idx) synthForChunk = -1;
                return;
            }
            if (synthRetryIdx != idx) {
                synthRetryIdx = idx;
                synthRetryCount = 0;
            }
            synthRetryCount++;
            final int attempt = synthRetryCount;
            if (attempt <= MAX_CHUNK_RETRIES) {
                android.util.Log.w("TTSFgSvc", "synth chunk " + idx + " failed (" + reason
                        + "), retry " + attempt + "/" + MAX_CHUNK_RETRIES);
                emitLog("synth chunk" + idx + " fail(" + reason + "), retry "
                        + attempt + "/" + MAX_CHUNK_RETRIES);
                synthForChunk = idx;
                ttsHandler.postDelayed(() -> {
                    if (speakGen != gen) return;
                    if (isPaused || (isStopped && !isPreSynthesis)) {
                        if (synthForChunk == idx) synthForChunk = -1;
                        return;
                    }
                    synthForChunk = idx;
                    doSynthesizeChunk(idx);
                }, 150L * attempt);
                return;
            }
            // 重试耗尽
            synthRetryIdx = -1;
            synthRetryCount = 0;
            synthForChunk = -1;
            emitLog("synth chunk" + idx + " failed after retries (" + reason + ")");
            if (isPreSynthesis) {
                emitLog("pre-synth retries exhausted");
                return;
            }
            if (idx == chunkIndex) {
                // 当前块失败：切直读模式继续读同一块，不丢内容
                mainHandler.post(() -> switchToDirectSpeak(gen));
            } else {
                // 预合成下一块失败：清掉残留，当前块播完后 playChunkOnly 会以新计数重新合成
                deleteTempFile(nextTempFile);
                nextTempFile = null;
                emitLog("prefetch chunk" + idx + " failed after retries; will resynthesize later");
            }
        };
        if (Looper.myLooper() == ttsHandler.getLooper()) task.run();
        else ttsHandler.post(task);
    }

    /** 切换到 speak() 直读降级并从当前 chunk 继续（必须在主线程调用）。 */
    private void switchToDirectSpeak(final int gen) {
        if (speakGen != gen || isStopped || isPaused) return;
        if (useSpeakDirect) return;
        useSpeakDirect = true;
        sLastSpeakDirect = true;
        sLastDirectStarted = false;
        synthFailureCount = 0;
        synthForChunk = -1;
        synthRetryIdx = -1;
        synthRetryCount = 0;
        directRetryIdx = -1;
        directRetryCount = 0;
        activeDirectUid = null;
        // 直读进度按已完成块累计；切换前已播完的块要计入，避免 charsDone 跳回 0
        int doneChars = 0;
        for (int i = 0; i < chunkIndex && i < chunks.size(); i++) doneChars += chunks.get(i).length();
        directSpeakCharsDone = doneChars;
        emitLog("switch to speak() direct mode: synthesizeToFile failed after retries");
        stopPositionBroadcast();
        releaseMediaPlayer();
        deleteTempFile(nextTempFile);
        nextTempFile = null;
        ttsHandler.post(() -> {
            if (speakGen != gen || isStopped || isPaused) return;
            playDirectSpeakChunk();
        });
    }

    /** 直读模式当前块失败：重试同一块，重试耗尽才回报错误（不静默跳块）。 */
    private void handleDirectChunkFailure(final int gen) {
        if (mainHandler == null) return;
        Runnable task = () -> {
            if (speakGen != gen || isStopped || isPaused || !useSpeakDirect) return;
            if (directRetryIdx != chunkIndex) {
                directRetryIdx = chunkIndex;
                directRetryCount = 0;
            }
            directRetryCount++;
            final int attempt = directRetryCount;
            if (attempt <= MAX_CHUNK_RETRIES) {
                emitLog("direct chunk" + chunkIndex + " error, retry "
                        + attempt + "/" + MAX_CHUNK_RETRIES);
                final int retryChunk = chunkIndex;
                ttsHandler.postDelayed(() -> {
                    if (speakGen != gen || isStopped || isPaused || !useSpeakDirect) return;
                    if (chunkIndex != retryChunk) return;
                    playDirectSpeakChunk();
                }, 200L * attempt);
                return;
            }
            directRetryIdx = -1;
            directRetryCount = 0;
            activeDirectUid = null;
            emitLog("direct chunk" + chunkIndex + " failed after retries → error");
            notifyError("语音朗读连续出错（第" + (chunkIndex + 1)
                    + "段），请更换系统“文字转语音”引擎后重试");
        };
        if (Looper.myLooper() == mainHandler.getLooper()) task.run();
        else mainHandler.post(task);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        // Android 要求 startForegroundService() 后 5 秒内必须调 startForeground()。
        // 在所有分支之前统一调用：无论 Intent 为 null、系统重建，还是任何 ACTION，
        // 都能保证在 onStartCommand() 入口处立即满足要求，彻底避免超时崩溃。
        Notification notif0 = buildNotification(false);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIF_ID, notif0, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
        } else {
            startForeground(NOTIF_ID, notif0);
        }

        if (intent == null || intent.getAction() == null) {
            // START_STICKY 重建 or 系统传入空 Intent：直接停止即可。
            stopSelf();
            return START_NOT_STICKY;
        }

        // ★ 入口日志：确认 service 收到了哪个 action
        emitLog("onStartCommand: " + intent.getAction()
                + " isStopped=" + isStopped + " ttsReady=" + ttsReady
                + " chunks=" + chunks.size());

        switch (intent.getAction()) {
            case ACTION_SPEAK:    handleSpeak(intent);   break;
            case ACTION_STOP:     handleStop();           break;
            case ACTION_PAUSE:    handlePause();          break;
            case ACTION_RESUME:   handleResume();         break;
            case ACTION_SET_RATE: handleSetRate(intent);  break;
            case ACTION_PRE_SPEAK: handlePreSpeak(intent); break;
            case ACTION_WARMUP:
                // 仅启动 Service + 触发 initTts()（onCreate 中已调用）。
                // 使 TTS 引擎在用户点击播放前就绑定就绪，省去 2-3 秒初始化延迟。
                android.util.Log.i("TTSFgSvc", "warmup: ttsReady=" + ttsReady);
                emitLog("warmup: ttsReady=" + ttsReady);
                break;
        }
        return START_STICKY;
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }

    @Override
    public void onDestroy() {
        isStopped = true;
        ttsReady  = false;
        if (mainHandler != null) mainHandler.removeCallbacksAndMessages(null);
        if (ttsHandler  != null) ttsHandler.removeCallbacksAndMessages(null);
        positionRunnable  = null;
        synthForChunk = -1;
        releaseMediaPlayer();
        deleteTempFile(nextTempFile);
        nextTempFile = null;
        cleanTempFiles();
        if (ttsHandlerThread != null) { ttsHandlerThread.quitSafely(); ttsHandlerThread = null; }
        releaseWakeLock();
        abandonAudioFocus();
        if (mediaSession != null) {
            mediaSession.setActive(false);
            mediaSession.release();
            mediaSession = null;
        }
        TextToSpeech t = tts;
        tts = null;
        ttsReady = false;
        if (t != null) {
            t.stop();
            // ★ 不关闭静态实例：保留 sStaticTts 供 Service 重建后复用，省去重新绑定开销。
            //   仅当不是静态实例时才 shutdown（回退路径创建的本地实例）。
            if (t != sStaticTts) {
                t.shutdown();
            }
        }
        if (sInstance == this) sInstance = null;
        super.onDestroy();
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        emitLog("onTaskRemoved: stopping playback and service");
        // 用户从最近任务列表划掉应用 → 完全停止朗读，不暂停不恢复
        handleStop();
        // handleStop() 内部 schedulePendingStop() 延迟 2 秒销毁 Service（宽限期），
        // 但杀进程场景应立即停止，取消延迟并直接销毁
        cancelPendingStop();
        stopSelf();
        super.onTaskRemoved(rootIntent);
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Action handlers
    // ═══════════════════════════════════════════════════════════════════════

    private void handleSpeak(Intent intent) {
        long _t0 = System.currentTimeMillis(); // ★ 出声延迟计时起点
        // ★ 设备诊断日志：排查华为/鸿蒙设备 TTS 兼容性问题时关键信息
        android.util.Log.i("TTSFgSvc", "handleSpeak: device=" + Build.MANUFACTURER + "/" + Build.BRAND
                + "/" + Build.MODEL + " sdk=" + Build.VERSION.SDK_INT
                + " harmony=" + isHarmonyDevice()
                + " useSpeakDirect=" + useSpeakDirect);
        // 取消宽限期内挂起的延迟停止，循环播放时复用现有 TTS 实例而无需重建 Service
        cancelPendingStop();
        String text   = intent.getStringExtra("text");
        String lang   = intent.getStringExtra("lang");
        String title  = intent.getStringExtra("title");
        String artist = intent.getStringExtra("artist");
        if (lang   != null && !lang.isEmpty())   playLang   = lang;
        if (title  != null && !title.isEmpty())  playTitle  = title;
        if (artist != null && !artist.isEmpty()) playArtist = artist;
        playRate             = intent.getFloatExtra("rate", 1.0f);
        loopEnabled          = intent.getBooleanExtra("loop", false);
        // JS 现在传完整文本，seek 偏移由 startSecs/totalSecs 比率计算 chunkIndex 实现，
        // 循环时 chunkIndex=0 对应全文开头，不再受熄屏截断位置影响。
        sliceStartPositionMs = 0;
        fullTotalDurationMs  = (long)(intent.getFloatExtra("totalSecs", 0f) * 1000L);

        // startForeground() 已在 onStartCommand() 最顶部统一调用，此处更新通知为播放状态。
        updateNotification(true);

        if (text == null || text.trim().isEmpty()) {
            notifyError("文本为空");
            return;
        }

        float seekSecs  = intent.getFloatExtra("startSecs", 0f);
        float totalSecs = intent.getFloatExtra("totalSecs", 0f);

        // Reset state
        // ★ 始终取消进行中的预合成并递增 speakGen：
        //   预合成可能来自上一个页面的文本（用户导航后 ttsStopped 事件触发），
        //   等待旧预合成完成会导致 5-8 秒延迟（pre-synth 合成 200 字符需 3-5 秒，
        //   加上 JS 5s 超时重试的叠加）。
        //   如果预合成文件已存在，下方 _hasPreFile 检查会捕获并使用（20ms 快速路径）；
        //   如果文件尚未生成，取消旧合成并走正常路径更安全。
        isStopped    = false;
        isPaused     = false;
        pausedByUser = false;
        chunkIndex   = 0;
        chunkStartPositionMs = 0;
        currentChunkActualDurationMs = 0;
        preSpeakPending = false;
        speakGen++;
        isPreSynthesis = false; // 正式播放，退出预合成模式
        // ★ 激活 MediaSession：播放开始时才在锁屏/通知栏显示媒体控件
        if (mediaSession != null) mediaSession.setActive(true);
        // 重置播放模式和失败计数（每次新 speak 从 synthesizeToFile 开始尝试）
        useSpeakDirect = false;
        sLastSpeakDirect = false;
        sLastDirectStarted = false;
        synthFailureCount = 0;
        directSpeakCharsDone = 0;
        directChunkStarted = false;
        directChunkStartWallMs = 0;
        synthForChunk = -1;
        synthRetryIdx = -1;
        synthRetryCount = 0;
        directRetryIdx = -1;
        directRetryCount = 0;
        activeDirectUid = null;
        // ★ 不释放 MediaPlayer 原生资源：startMediaPlayer() 会复用现有实例（reset），
        //   避免 release()+new() 的开销（~30-50ms）。仅 stop 当前播放。
        {
            MediaPlayer mp = mediaPlayer;
            if (mp != null) {
                try { if (mp.isPlaying()) mp.stop(); } catch (Exception ignored) {}
                try { mp.reset(); } catch (Exception ignored) {}
            }
        }
        deleteTempFile(nextTempFile);
        nextTempFile = null;
        // 清理旧 generation 的临时文件，但保留上一 gen 的文件（可能是预合成结果）。
        // handlePreSpeak 用 speakGen=N，然后此处 speakGen++ 变为 N+1，
        // 预合成文件名为 tts_gN_c0.wav，需保留供 playChunkOnly() 复用。
        cleanStaleTempFiles(speakGen, speakGen - 1);
        chunks.clear();
        chunks.addAll(splitText(text, CHUNK_SIZE));
        totalTextLength = text.length();

        long _t1 = System.currentTimeMillis();

        // 根据 startSecs/totalSecs 比率跳到正确的起始 chunk（替代之前由 JS sliceText 实现的 seek）
        if (seekSecs > 0f && totalSecs > 0f && totalTextLength > 0) {
            int targetChar = (int)(totalTextLength * (seekSecs / totalSecs));
            int cumLen = 0;
            for (int i = 0; i < chunks.size(); i++) {
                if (cumLen + chunks.get(i).length() > targetChar) {
                    chunkIndex = i;
                    break;
                }
                cumLen += chunks.get(i).length();
            }
        }

        if (!requestAudioFocus()) {
            // 音频焦点申请被拒（OxygenOS/MIUI 省电策略等），降级继续播放。
            // TTS 引擎不强依赖焦点，绝大多数情况下仍可正常发声；
            // 拒绝报错反而让用户完全无法使用，降级比报错更合理。
            android.util.Log.w("TTSFgSvc", "requestAudioFocus failed, continuing anyway");
        }

        acquireWakeLock();
        updatePlaybackState(true);

        long _t2 = System.currentTimeMillis();

        // 检查预合成文件
        File _preCheck = new File(getCacheDir(), "tts_g" + speakGen + "_c0.wav");
        boolean _hasPreFile = _preCheck.exists() && _preCheck.length() > 0;
        if (!_hasPreFile) {
            File _preCheck2 = new File(getCacheDir(), "tts_g" + (speakGen - 1) + "_c0.wav");
            _hasPreFile = _preCheck2.exists() && _preCheck2.length() > 0;
        }

        android.util.Log.i("TTSFgSvc", "handleSpeak: ttsReady=" + ttsReady
                + ", preSynthFile=" + _hasPreFile
                + ", gen=" + speakGen
                + ", setupMs=" + (_t1 - _t0)
                + ", focusMs=" + (_t2 - _t1));
        emitLog("handleSpeak: ttsReady=" + ttsReady + ", preSynth=" + _hasPreFile
                + ", gen=" + speakGen + ", setup=" + (_t1 - _t0) + "ms, focus=" + (_t2 - _t1) + "ms");

        if (ttsReady) {
            // ★ tts.stop() 必须在 ttsHandler 线程调用，主线程调用会导致
            //   后续 synthesizeToFile 被引擎静默丢弃。
            //   将 stop 投递到 ttsHandler，再延迟执行 playChunkOnly，
            //   确保 stop 和合成在同一线程顺序执行。
            final int gen = speakGen;
            // ★ 有预合成文件时仅延迟 20ms（够 tts.stop() 响应即可），
            //   无预合成文件时 80ms 给引擎更多时间排空队列。
            long delay = _hasPreFile ? 20 : 80;
            ttsHandler.postDelayed(() -> {
                // ★ 在 ttsHandler 线程上执行 tts.stop()，而非主线程
                TextToSpeech t = tts;
                if (t != null) try { t.stop(); } catch (Exception e) {
                    android.util.Log.w("TTSFgSvc", "handleSpeak ttsReady ttsHandler tts.stop() error: " + e.getMessage());
                }
                ttsHandler.postDelayed(() -> {
                    emitLog("postDelayed fired: speakGen=" + speakGen + "/" + gen
                            + " isStopped=" + isStopped + " isPaused=" + isPaused);
                    if (speakGen != gen || isStopped) {
                        emitLog("postDelayed GUARD: rejected! speakGen=" + speakGen
                                + "/" + gen + " stopped=" + isStopped);
                        return;
                    }
                    // ★ 覆盖 handleFocusLossPause 在等待期间可能设置的 isPaused=true。
                    //   handleSpeak() 明确启动新播放，音频焦点丢失不应阻断首次出声。
                    //   焦点归还时 handleResume() 会正常恢复。
                    if (isPaused) {
                        emitLog("postDelayed: overriding isPaused (was set by focusLoss during wait)");
                        isPaused = false;
                        pausedByUser = false;
                    }
                    long _t3 = System.currentTimeMillis();
                    android.util.Log.i("TTSFgSvc", "playChunkOnly after " + (_t3 - _t2) + "ms wait (delay=" + delay + ")");
                    emitLog("playChunk delay=" + delay + "ms, actual=" + (_t3 - _t2) + "ms");
                    playChunkOnly();
                    // ★ 非关键更新延迟到播放启动后：锁屏标题和 MediaSession metadata
                    updateMediaMetadata();
                    long _total = System.currentTimeMillis() - _t0;
                    android.util.Log.i("TTSFgSvc", "playChunkOnly done, total handleSpeak→play=" + _total + "ms");
                    emitLog("handleSpeak→play total=" + _total + "ms");
                }, delay);
            }, 0);
        } else if (ttsInitFailed) {
            // 上次全部重试均失败，用户再次点播放时允许重新初始化。
            android.util.Log.w("TTSFgSvc", "Re-attempting TTS init after previous failure");
            ttsInitRetries = 0;
            ttsInitFailed = false;
            initTts();
            // chunks 已设置好，initTts 成功后的回调里会自动调用 playChunkOnly()
        } else {
            // ★ ttsReady=false 且 ttsInitFailed=false：
            //   TTS 可能仍在初始化中（onCreate 触发），也可能回调已丢失（Service 重建后）。
            //   无论如何，主动重新调用 initTts() 确保播放链不会断裂。
            //   initTts() 会优先复用静态预热实例，不会创建多余实例。
            android.util.Log.i("TTSFgSvc", "handleSpeak: ttsReady=false, re-calling initTts()");
            emitLog("handleSpeak: ttsReady=false, re-init");
            ttsInitRetries = 0;
            initTts();
        }
    }

    /**
     * 预合成首 chunk：页面加载时由 JS 调用，提前合成第一个 chunk 的 WAV 文件。
     * 用户随后点击播放时，handleSpeak() 发现 synthForChunk==0 会跳过合成，直接播放。
     * 注意：此方法不创建 MediaPlayer、不播放音频、不更新通知栏。
     */
    private void handlePreSpeak(Intent intent) {
        // 仅在正在播放时跳过（isStopped=false 表示活跃播放中）
        // 注意：不检查 chunks.isEmpty()——handleStop() 不清 chunks，
        // 若检查会导致 cancel()→handleStop()→schedulePendingStop() 后的
        // preSynthesize 被错误跳过，且 2 秒后 Service 被销毁。
        if (!isStopped) return;

        // 取消 handleStop/finishPlayback 可能挂起的延迟销毁（2 秒宽限期），
        // 使 Service 在预合成期间保持存活。
        cancelPendingStop();

        android.util.Log.i("TTSFgSvc", "handlePreSpeak: proceed, chunks=" + chunks.size()
                + " ttsReady=" + ttsReady + " speakGen=" + speakGen);
        emitLog("handlePreSpeak: proceed, chunks=" + chunks.size() + " ttsReady=" + ttsReady);

        String lang = intent.getStringExtra("lang");
        if (lang != null && !lang.isEmpty()) playLang = lang;
        playRate = intent.getFloatExtra("rate", 1.0f);

        String text = intent.getStringExtra("text");
        if (text == null || text.trim().isEmpty()) {
            // 无文本（页面加载中）：仅触发 TTS 引擎初始化预热，
            // 使引擎在用户稍后点击播放时已就绪，省去 2-3 秒初始化延迟。
            if (!ttsReady && !ttsInitFailed) {
                // initTts() 已在 onCreate() 调用，此处无需重复；
                // 但若之前全部重试均失败，允许重新初始化。
            } else if (ttsInitFailed) {
                ttsInitRetries = 0;
                ttsInitFailed = false;
                initTts();
            }
            return;
        }

        chunks.clear();
        chunks.addAll(splitText(text, CHUNK_SIZE));
        totalTextLength = text.length();
        chunkIndex = 0;
        speakGen++;
        preSpeakPending = true; // 标志预合成已排队，doSynthesizeChunk 执行时清除
        isStopped = true;  // 保持 stopped：onDone/onError 中不会触发播放
        isPreSynthesis = true; // 预合成模式：onDone 保留文件而不删除
        isPaused = false;
        useSpeakDirect = false;
        synthFailureCount = 0;
        synthForChunk = -1;
        synthRetryIdx = -1;
        synthRetryCount = 0;
        directRetryIdx = -1;
        directRetryCount = 0;
        activeDirectUid = null;

        if (ttsReady) {
            // ★ stop 和 synthesize 必须在 ttsHandler 线程上顺序执行：
            //   1) 主线程调用 tts.stop() 会导致引擎内部状态异常，后续
            //      synthesizeToFile 被静默丢弃——因此 stop 也必须在 ttsHandler 上。
            //   2) 同一线程顺序执行保证 stop 完成后引擎已完全重置，
            //      200ms 延迟后 synthesizeToFile 在干净的引擎上执行。
            //   3) Router 双重 dispatch 会产生两次 handlePreSpeak，第二次
            //      的 stop 会取消第一次正在进行的合成（speakGen 守卫），
            //      然后 200ms 后第二次合成在干净引擎上执行，不会竞态。
            //   4) handleStop 的 50ms stop 已无条件执行（无 speakGen 守卫），
            //      此处的 post() 在 ttsHandler 队列中排在 handleStop 的 stop 之后，
            //      200ms 延迟从 stop 完成后开始计算，时间充裕。
            final int capturedGen = speakGen;
            ttsHandler.post(() -> {
                // 第一步：在 ttsHandler 线程上停止引擎（非主线程！）
                TextToSpeech t = tts;
                if (t != null) try { t.stop(); } catch (Exception e) {
                    android.util.Log.w("TTSFgSvc", "handlePreSpeak ttsHandler tts.stop() error: " + e.getMessage());
                }
                // 第二步：延迟 200ms 后合成（给引擎充足的重置时间）
                ttsHandler.postDelayed(() -> {
                    if (speakGen != capturedGen) return;
                    if (synthForChunk != -1) return;
                    doSynthesizeChunk(0);
                }, 200);
            });
        }
        // TTS 尚未就绪时，initTts() 成功回调会检测 chunks 非空并启动预合成
    }

    private void handleSetRate(Intent intent) {
        float newRate = intent.getFloatExtra("rate", playRate);
        playRate = newRate;
        if (useSpeakDirect) {
            // speak 模式：通过 setSpeechRate 应用新倍率（当前正在朗读的 chunk 不受影响，下一个 chunk 生效）
            TextToSpeech t = tts;
            if (t != null) t.setSpeechRate(Math.max(0.1f, newRate));
        } else {
            // synthesizeToFile 模式：通过 MediaPlayer.setPlaybackParams() 更新倍率，无需重启合成/播放。
            // API >= 23 才支持 PlaybackParams。
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && mediaPlayer != null) {
                try {
                    PlaybackParams pp = new PlaybackParams();
                    pp.setSpeed(Math.max(0.1f, newRate));
                    pp.setPitch(1.0f);
                    mediaPlayer.setPlaybackParams(pp);
                } catch (Exception e) {
                    android.util.Log.w("TTSFgSvc", "setPlaybackParams failed: " + e.getMessage());
                }
            }
        }
        // 更新 MediaSession 锁屏进度条采用新倍率（暂停时也需更新）
        updatePlaybackState(!isPaused && !isStopped);
    }

    private void handleStop() {
        emitLog("handleStop called: speakGen=" + speakGen + " chunks=" + chunks.size());
        preSpeakPending = false; // 清除预合成排队标志，避免残留到新会话
        isStopped    = true;
        isPaused     = false;
        pausedByUser = false;
        isPreSynthesis = false;
        // ★ 取消 MediaSession 激活：停止播放后移除锁屏媒体控件
        if (mediaSession != null) mediaSession.setActive(false);
        cancelPendingStop();
        stopPositionBroadcast();
        synthForChunk = -1;
        synthRetryIdx = -1;
        synthRetryCount = 0;
        directRetryIdx = -1;
        directRetryCount = 0;
        activeDirectUid = null;
        releaseMediaPlayer();
        if (useSpeakDirect) {
            // speak 模式：音频由引擎直接播放，tts.stop() 立即停止。
            if (tts != null) tts.stop();
            speakGen++;
        } else {
            // ★ synthesizeToFile 模式：安全停止引擎。
            //   在 ttsHandler 线程上投递 tts.stop()，而非主线程。
            //   ttsHandler 是 synthesizeToFile 的执行线程，从此线程调用 stop()
            //   不会导致引擎进入异常状态（主线程调用才会导致后续
            //   synthesizeToFile 被静默丢弃）。
            //   50ms 延迟给引擎一个完成当前合成的窗口，避免中途强制截断。
            speakGen++;
            TextToSpeech t = tts;
            if (t != null) {
                ttsHandler.postDelayed(() -> {
                    // ★ 无 speakGen 守卫：handleStop 的 tts.stop() 必须始终执行。
                    //   handlePreSpeak 递增 speakGen 不应阻止这个必要的引擎停止——
                    //   事实上 handlePreSpeak 依赖此 stop 清理引擎残留合成，
                    //   否则后续 synthesizeToFile 会被引擎静默丢弃。
                    //   handleStop 的 50ms stop 始终在 handlePreSpeak 的 200ms
                    //   synthesis 之前完成，时序安全。
                    try { t.stop(); } catch (Exception e) {
                        android.util.Log.w("TTSFgSvc", "handleStop delayed tts.stop() error: " + e.getMessage());
                    }
                }, 50);
            }
        }
        // ★ 不调 cleanTempFiles()：引擎可能正在写 N+1 预合成文件，
        //   删除正在写的文件会导致引擎进入异常状态，后续 synthesizeToFile 被静默丢弃。
        //   旧文件由 handleSpeak() 的 cleanStaleTempFiles() 清理。
        deleteTempFile(nextTempFile);
        nextTempFile = null;
        // 不立即销毁 Service：保留 TTS 引擎实例，下次播放无需重新初始化（省 2-3 秒）。
        // 使用与 finishPlayback() 相同的 2 秒宽限期；若期间收到新 speak()，
        // cancelPendingStop() 会取消销毁并继续播放。
        updateNotification(false);
        schedulePendingStop();
        // ★ 通知 JS：STOP 已处理完毕（speakGen+1 已使旧操作失效、tts.stop() 已投递），
        //    JS 收到 ttsStopped 事件后可安全启动 preSynthesize，无需硬编码 3s 延迟。
        //    synthesizeToFile 模式下 tts.stop() 已投递 50ms 延迟，再留 50ms 余量确保完成。
        Runnable r = onServiceStopped;
        onServiceStopped = null;
        if (r != null) {
            mainHandler.postDelayed(r, 100);
        }
        // ★ 额外通知 JS 同步 state：通知栏/锁屏停止按钮直接走 Java 侧，
        //    JS 不知道播放已被停止，回到 APP 后 UI 状态不同步。
        //    通过 listener.onStop() 发送 ttsStateChanged 事件。
        emitStateChanged("stopped");
    }

    private void handlePause() {
        if (isPaused || isStopped) return;
        cancelPendingStop();
        pausedByUser = true; // 用户主动暂停，焦点归还后不自动恢复
        isPaused = true;
        // ★ 不再 speakGen++：isPaused 守卫足以使旧合成回调失效，
        //   保持 speakGen 不变可保留 MediaPlayer OnCompletionListener 的有效性，
        //   修复暂停恢复后只能播放一个 chunk（~200字符）就停止的 bug。
        synthForChunk = -1; // 合成已取消
        synthRetryIdx = -1;
        synthRetryCount = 0;
        activeDirectUid = null;
        stopPositionBroadcast();

        // ★ tts.stop() 必须在 ttsHandler 线程调用，主线程调用会导致
        //   后续 synthesizeToFile 被引擎静默丢弃。
        {
            final TextToSpeech t = tts;
            if (t != null) {
                ttsHandler.post(() -> {
                    try { t.stop(); } catch (Exception e) {
                        android.util.Log.w("TTSFgSvc", "handlePause ttsHandler tts.stop() error: " + e.getMessage());
                    }
                });
            }
        }

        // 暂停 MediaPlayer（保留位置，恢复时可继续）
        if (mediaPlayer != null) {
            try {
                if (mediaPlayer.isPlaying()) mediaPlayer.pause();
            } catch (Exception ignored) {}
        }

        // 删除预生成的 N+1 文件（暂停后状态重置，恢复时重新预生成）
        deleteTempFile(nextTempFile);
        nextTempFile = null;

        // 冻结位置：暂停后 getCurrentPositionMs() 依赖 mediaPlayer.getCurrentPosition()（不变）
        updateNotification(false);
        // ★ 通知 JS 同步 state：通知栏/锁屏暂停按钮直接走 Java 侧
        emitStateChanged("paused");
    }

    private void handleResume() {
        // ★ isStopped + 有预合成数据：锁屏/蓝牙等外部媒体控件触发的「首次播放」
        //   场景：用户打开 APP 后切到后台（预合成完成但未点播放），锁屏出现媒体控件后点击播放。
        //   ★ isPreSynthesis 守卫：预合成阶段（页面刚加载，用户未点播放）时，
        //     锁屏/蓝牙等外部控件不应触发播放，否则用户"关不上"。
        if (isStopped && !chunks.isEmpty() && !isPreSynthesis) {
            emitLog("handleResume: isStopped with chunks, starting playback from pre-synth");
            isStopped = false;
            isPaused  = false;
            pausedByUser = false;
            speakGen++;
            isPreSynthesis = false;
            synthForChunk = -1;
            synthRetryIdx = -1;
            synthRetryCount = 0;
            directRetryIdx = -1;
            directRetryCount = 0;
            activeDirectUid = null;
            // ★ 激活 MediaSession：播放开始时才在锁屏显示媒体控件
            if (mediaSession != null) mediaSession.setActive(true);
            if (!requestAudioFocus()) {
                android.util.Log.w("TTSFgSvc", "requestAudioFocus failed in handleResume, continuing");
            }
            acquireWakeLock();
            updateNotification(true);
            updatePlaybackState(true);
            emitStateChanged("playing");
            if (ttsReady) {
                final int gen = speakGen;
                ttsHandler.postDelayed(() -> {
                    if (speakGen != gen || isStopped) return;
                    playChunkOnly();
                }, 80);
            }
            return;
        }
        if (!isPaused || isStopped) return;
        cancelPendingStop();
        isPaused     = false;
        pausedByUser = false;
        // ★ speakGen++ 从顶部移至各分支内部：
        //   MediaPlayer 恢复路径不递增（保留 OnCompletionListener 的有效性）；
        //   speak 模式和重新合成路径递增（新 utterance / MediaPlayer 需要新的 gen）。
        updateNotification(true);
        emitStateChanged("playing");

        if (useSpeakDirect) {
            // speak 模式：没有 MediaPlayer，直接从当前 chunk 重新朗读
            speakGen++; // 新 utterance 将携带新 gen，安全递增
            directRetryIdx = -1;
            directRetryCount = 0;
            activeDirectUid = null;
            // 位置广播交给 onStart（真正开始播放时）启动，避免暂停恢复后提前推静止位置
            ttsHandler.post(this::playDirectSpeakChunk);
            return;
        }

        if (mediaPlayer != null) {
            // MediaPlayer 处于暂停状态，直接恢复；同时应用最新倍率（暂停期间可能已更改）
            // ★ 不递增 speakGen：OnCompletionListener 携带的旧 gen 必须与 speakGen 匹配
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    PlaybackParams pp = new PlaybackParams();
                    pp.setSpeed(Math.max(0.1f, playRate));
                    pp.setPitch(1.0f);
                    mediaPlayer.setPlaybackParams(pp);
                }
                mediaPlayer.start();
                startPositionBroadcast();
                {
                    final MediaPlayer rmp = mediaPlayer;
                    final int resumeToken = ++playToken;
                    armMediaStallWatchdog(rmp, speakGen, resumeToken);
                }
                // 补发 N+1 预生成（暂停时已取消）
                final int prefetchIdx = chunkIndex + 1;
                final int gen = speakGen;
                ttsHandler.post(() -> {
                    if (speakGen != gen || isStopped || isPaused) return;
                    if (prefetchIdx < chunks.size() && synthForChunk != prefetchIdx) {
                        doSynthesizeChunk(prefetchIdx);
                    }
                });
            } catch (Exception e) {
                android.util.Log.w("TTSFgSvc", "MediaPlayer resume failed, re-synthesizing");
                releaseMediaPlayer();
                ttsHandler.post(this::playChunkOnly);
            }
        } else {
            // 合成被中断（暂停时 tts.stop() 取消了进行中的合成）→ 重新合成当前 chunk
            speakGen++; // 将创建新 MediaPlayer，安全递增
            synthRetryIdx = -1;
            synthRetryCount = 0;
            ttsHandler.post(this::playChunkOnly);
        }
    }

    /**
     * 系统失焦导致的自动暂停（如接电话、其他媒体 App 接管音频焦点）。
     * 不设置 pausedByUser，焦点归还后（AUDIOFOCUS_GAIN）可自动恢复。
     */
    private void handleFocusLossPause() {
        if (isPaused || isStopped) return;
        pausedByUser = false;
        isPaused = true;
        // ★ 不再 speakGen++：同 handlePause，isPaused 守卫已足够
        synthForChunk = -1;
        synthRetryIdx = -1;
        synthRetryCount = 0;
        activeDirectUid = null;
        stopPositionBroadcast();
        // ★ tts.stop() 必须在 ttsHandler 线程调用，主线程调用会导致
        //   后续 synthesizeToFile 被引擎静默丢弃。
        {
            final TextToSpeech t = tts;
            if (t != null) {
                ttsHandler.post(() -> {
                    try { t.stop(); } catch (Exception e) {
                        android.util.Log.w("TTSFgSvc", "handleFocusLossPause ttsHandler tts.stop() error: " + e.getMessage());
                    }
                });
            }
        }
        if (mediaPlayer != null) {
            try {
                if (mediaPlayer.isPlaying()) mediaPlayer.pause();
            } catch (Exception ignored) {}
        }
        deleteTempFile(nextTempFile);
        nextTempFile = null;
        updateNotification(false);
    }

    // ═══════════════════════════════════════════════════════════════════════
    // TTS core
    // ═══════════════════════════════════════════════════════════════════════

    private void setTtsParams() {
        // 始终使用 setLanguage()，跟随系统设定的默认音色。
        Locale locale;
        try {
            locale = Locale.forLanguageTag(playLang);
        } catch (Exception e) {
            locale = Locale.CHINA;
        }
        int r = tts.setLanguage(locale);
        if (r == TextToSpeech.LANG_MISSING_DATA || r == TextToSpeech.LANG_NOT_SUPPORTED) {
            tts.setLanguage(Locale.CHINA);
        }
        // 合成始终用 1.0f：变速由 MediaPlayer.PlaybackParams 实现（时间拉伸，不变调）。
        // 对于 API < 23 无法使用 PlaybackParams 的设备，播放速度固定为 1x。
        tts.setSpeechRate(1.0f);
    }

    /**
     * 中文语音包探测：仅当引擎明确报告缺数据/不支持 zh-CN 时报错（fail-open）。
     * 返回 true 表示已上报错误、调用方应立即停止本次播放流程。
     */
    private boolean abortIfChineseVoiceMissing() {
        TextToSpeech t = tts;
        if (t == null) return false;
        int av;
        try {
            av = t.isLanguageAvailable(Locale.SIMPLIFIED_CHINESE);
        } catch (Exception e) {
            return false; // 探测失败放行
        }
        if (av == TextToSpeech.LANG_MISSING_DATA || av == TextToSpeech.LANG_NOT_SUPPORTED) {
            android.util.Log.w("TTSFgSvc", "zh-CN voice data unavailable (av=" + av + "), aborting");
            emitLog("zh voice pack missing → error (av=" + av + ")");
            mainHandler.post(() -> notifyError(
                    "TTS 引擎缺少中文语音包，请在系统设置的「文字转语音」中安装中文语音数据后再试"));
            return true;
        }
        return false;
    }


    /**
     * 合成当前 chunkIndex 对应的 chunk 到临时文件（synthesizeToFile）。
     * 每块播放前由 ttsHandler 调用；预生成 N+1 时也走此方法（传入 idx）。
     * N+1 预生成：startMediaPlayer 播放开始后会再次调用 doSynthesizeChunk(chunkIndex+1)。
     */
    private void playChunkOnly() {
        if (!ttsReady || isStopped || isPaused) return;
        // ★ 语音包缺失探测（华为鸿蒙「假成功」修复）：
        //   部分引擎 onInit 回调 SUCCESS 但缺少中文语音数据：synthesizeToFile 产出空 WAV
        //   （触发 useSpeakDirect 降级），随后 speak() 返回 SUCCESS 却既不出声也不回调，
        //   导致 JS 侧 Promise 永久挂起（界面正常但无声）。
        //   在播放入口做权威探测：仅当引擎明确报告缺数据/不支持 zh-CN 时才拦截报错，
        //   探测异常或其他返回值一律放行（fail-open，避免误伤正常设备）。
        //   注意：预合成路径（doSynthesizeChunk）不经过此处，页面加载时不会误触发报错。
        //   ★ 探测必须在 useSpeakDirect 分支之前：直读模式同样需要中文语音数据。
        if (abortIfChineseVoiceMissing()) return;
        if (useSpeakDirect) {
            playDirectSpeakChunk();
            return;
        }
        if (chunkIndex >= chunks.size()) {
            notifyFinished();
            return;
        }
        acquireWakeLock();
        // ★ 先检查预合成文件，再检查 synthForChunk：
        //   页面切换时旧的 doSynthesizeChunk 可能在 ttsHandler 上运行并设置 synthForChunk=0，
        //   然后被 handleSpeak 的 tts.stop() 取消。如果先检查 synthForChunk==chunkIndex
        //   会提前返回，等待永远不会到达的 onDone，导致 chunk0 被跳过。
        //   先检查预合成文件可以避免此问题：文件存在则直接播放，忽略过期的 synthForChunk。
        // 检查是否有预合成文件（由 handlePreSpeak 在页面加载时生成）
        // handlePreSpeak 用 speakGen=N，handleSpeak 将其递增为 N+1，
        // 因此预合成文件名为 tts_gN_c0.wav，需同时检查 speakGen 和 speakGen-1。
        File preFile = new File(getCacheDir(), "tts_g" + speakGen + "_c" + chunkIndex + ".wav");
        if (!preFile.exists() || preFile.length() == 0) {
            preFile = new File(getCacheDir(), "tts_g" + (speakGen - 1) + "_c" + chunkIndex + ".wav");
        }
        if (preFile.exists() && preFile.length() > 0) {
            synthForChunk = chunkIndex; // 标记已合成，防止重复提交
            android.util.Log.i("TTSFgSvc", "playChunkOnly: pre-synth file found (" + preFile.getName() + ", " + preFile.length() + "B)");
            emitLog("playChunk: pre-synth OK " + preFile.getName() + " " + (preFile.length() / 1024) + "KB");
            startMediaPlayer(preFile, speakGen);
        } else if (synthForChunk == chunkIndex) {
            // ★ 无预合成文件且合成已在进行中：等待 onDone() 触发 startMediaPlayer。
            //   仅在确认无预合成文件后才检查此条件，避免旧 synthForChunk 导致的误判。
            android.util.Log.i("TTSFgSvc", "playChunkOnly: synth already in progress for chunk " + chunkIndex);
            emitLog("playChunk: synth in progress, waiting for onDone");
        } else {
            android.util.Log.i("TTSFgSvc", "playChunkOnly: no pre-synth, synthesizing chunk " + chunkIndex);
            emitLog("playChunk: no pre-synth, synthesizing...");
            doSynthesizeChunk(chunkIndex);
        }
        chunkStartPositionMs = calculateChunkStartPositionMs();
        updatePlaybackState(true);
    }

    /**
     * 向 TTS 引擎提交指定 chunk 的合成任务（写入临时 WAV 文件）。
     * 合成结果通过 UtteranceProgressListener.onDone() 返回。
     * uid 格式 "g<gen>_c<idx>" 与现有 parseGen/parseChunk 兼容。
     */
    private void doSynthesizeChunk(int idx) {
        TextToSpeech t = tts;
        // 预合成模式下 isStopped=true 但允许合成（isPreSynthesis=true 时跳过 isStopped 检查）
        if (t == null || !ttsReady || (isStopped && !isPreSynthesis)) return;
        if (idx < 0 || idx >= chunks.size()) return;
        preSpeakPending = false; // 预合成已实际开始，清除排队标志
        String text = chunks.get(idx);
        String uid  = "g" + speakGen + "_c" + idx;
        File outFile = new File(getCacheDir(), "tts_" + uid + ".wav");
        emitLog("synth chunk" + idx + ": " + text.length() + " chars");
        android.util.Log.i("TTSFgSvc", "doSynthesizeChunk: idx=" + idx + ", len=" + text.length()
                + ", totalChunks=" + chunks.size());
        // 每块重设语言 + 1.0f 合成速率（华为/讯飞等引擎切换后可能重置语言或音色）
        long _beforeParams = System.currentTimeMillis();
        setTtsParams();
        long _paramsMs = System.currentTimeMillis() - _beforeParams;
        if (_paramsMs > 100) {
            emitLog("setTtsParams SLOW: " + _paramsMs + "ms");
        }
        synthForChunk = idx;
        synthStartTimeMs = System.currentTimeMillis();
        int ret = t.synthesizeToFile(text, (Bundle) null, outFile, uid);
        emitLog("synth chunk" + idx + " ret=" + (ret == TextToSpeech.SUCCESS ? "SUCCESS" : "ERROR(" + ret + ")"));
        android.util.Log.i("TTSFgSvc", "synthesizeToFile ret=" + ret + " for chunk " + idx);
        if (ret == TextToSpeech.ERROR) {
            // 首次失败：重设参数后立即重试一次
            setTtsParams();
            synthForChunk = idx;
            ret = t.synthesizeToFile(text, (Bundle) null, outFile, uid);
        }
        if (ret == TextToSpeech.ERROR) {
            // ★ 第二次失败：延迟 100ms 后第三次重试。
            //   tts.stop() 后引擎内部状态可能未完全恢复（尤其页面快速切换时），
            //   短暂等待后重试成功率显著提高。
            android.util.Log.w("TTSFgSvc", "synthesizeToFile attempt 2 failed for chunk " + idx + ", retrying after 100ms");
            emitLog("synth chunk" + idx + " retry#3 after 100ms");
            synthForChunk = idx;
            final int retryIdx = idx;
            final int retryGen = speakGen;
            ttsHandler.postDelayed(() -> {
                if (speakGen != retryGen) return; // 旧 generation 不触碰新会话状态
                if (isPaused || (isStopped && !isPreSynthesis)) {
                    synthForChunk = -1;
                    return;
                }
                TextToSpeech t2 = tts;
                if (t2 == null || !ttsReady) {
                    synthForChunk = -1;
                    return;
                }
                setTtsParams();
                synthForChunk = retryIdx;
                int r = t2.synthesizeToFile(chunks.get(retryIdx), (Bundle) null,
                        new File(getCacheDir(), "tts_g" + speakGen + "_c" + retryIdx + ".wav"),
                        "g" + speakGen + "_c" + retryIdx);
                if (r == TextToSpeech.ERROR) {
                    // 三次尝试均失败：交统一重试流程（重试本块，不静默跳过）
                    android.util.Log.w("TTSFgSvc", "synthesizeToFile all 3 attempts failed for chunk " + retryIdx);
                    handleSynthChunkFailure(retryIdx, retryGen, "synthesizeToFile ERROR x3");
                }
            }, 100);
            return;
        }
    }

    /**
     * speak() 直接播放模式：使用 TextToSpeech.speak() 朗读当前 chunk。
     * 作为 synthesizeToFile 的降级方案，适用于华为/OPPO 等设备。
     * 变速通过 tts.setSpeechRate() 实现（无法变速不变调，但保证有声音）。
     */
    private void playDirectSpeakChunk() {
        TextToSpeech t = tts;
        if (t == null || !ttsReady || isStopped || isPaused) return;
        if (abortIfChineseVoiceMissing()) return;
        if (chunkIndex >= chunks.size()) {
            mainHandler.post(this::notifyFinished);
            return;
        }
        String text = chunks.get(chunkIndex);
        final int curChunk = chunkIndex;
        final int gen = speakGen;
        // 直读 uid 用 "d" 前缀 + 尝试序号：与合成回调彻底隔离，旧尝试回调直接作废
        final String uid = "d" + gen + "_c" + curChunk + "_a" + (++directAttemptSeq);
        activeDirectUid = uid;
        setTtsParams();
        // speak 模式下变速通过 setSpeechRate 实现（合成和播放一体，不像 MediaPlayer 可以变速不变调）
        t.setSpeechRate(Math.max(0.1f, playRate));
        directChunkStarted = false;
        directChunkStartWallMs = 0;
        // QUEUE_FLUSH：重试/恢复时替换队列中尚未播放的旧 utterance，避免同块重复朗读
        int ret = t.speak(text, TextToSpeech.QUEUE_FLUSH, null, uid);
        // 更新进度位置
        chunkStartPositionMs = calculateChunkStartPositionMs();
        acquireWakeLock();
        updatePlaybackState(true);
        if (ret == TextToSpeech.ERROR) {
            // speak() 同步被拒；不依赖 onError 回调，主动重试本块（先作废旧 uid 防重复回调）
            android.util.Log.w("TTSFgSvc", "speak() returned ERROR for chunk " + curChunk);
            if (uid.equals(activeDirectUid)) activeDirectUid = null;
            handleDirectChunkFailure(gen);
            return;
        }
        // ★ 不在此处 startPositionBroadcast() / 推 onPosition：
        //   直读模式真正的播放起点是引擎 onStart（buildUtteranceListener 里启动广播与
        //   更新播放态），提前推会把「加入队列」伪装成「已开始播放」——JS 侧首音延迟
        //   变成假数据，且引擎假成功（永不 onStart）时也会被误判为位置已到达。
        // ★ 直读启动看门狗：引擎接受 speak() 却迟迟不回调 onStart = 假成功 → 回传错误。
        final String watchUid = uid;
        final int watchGen = gen;
        final int watchChunk = curChunk;
        mainHandler.postDelayed(() -> {
            if (speakGen != watchGen || isStopped || isPaused) return;
            if (!useSpeakDirect || chunkIndex != watchChunk || directChunkStarted) return;
            if (!watchUid.equals(activeDirectUid)) return; // 已被重试/新一轮替代
            android.util.Log.w("TTSFgSvc", "directSpeak watchdog: no onStart in "
                    + DIRECT_START_TIMEOUT_MS + "ms for chunk " + watchChunk);
            emitLog("directSpeak watchdog: no onStart → error");
            activeDirectUid = null;
            notifyError("语音引擎未响应朗读（直读无回调），请更换系统 TTS 引擎后重试");
        }, DIRECT_START_TIMEOUT_MS);
    }

    /**
     * speak 模式下 chunk 朗读完成（由 UtteranceProgressListener.onDone 触发，main thread）。
     * 推进 chunkIndex 并开始朗读下一个 chunk。
     */
    private void onDirectSpeakChunkDone(int gen) {
        if (speakGen != gen || isStopped || isPaused) return;
        directRetryIdx = -1;
        directRetryCount = 0;

        // 上报进度
        directSpeakCharsDone = 0;
        for (int i = 0; i <= chunkIndex && i < chunks.size(); i++) {
            directSpeakCharsDone += chunks.get(i).length();
        }
        if (totalTextLength > 0) {
            Listener cb = listener;
            if (cb != null) cb.onProgress(directSpeakCharsDone, totalTextLength);
        }

        chunkIndex++;
        if (chunkIndex >= chunks.size()) {
            stopPositionBroadcast();
            notifyFinished();
            return;
        }

        // 更新位置并朗读下一个 chunk
        chunkStartPositionMs = calculateChunkStartPositionMs();
        ttsHandler.post(() -> {
            if (speakGen != gen || isStopped || isPaused) return;
            playDirectSpeakChunk();
        });
    }

    /**
     * 开始每 50ms 向 JS 推送一次实际播放位置。重入安全。
     */
    private void startPositionBroadcast() {
        if (positionRunnable != null) return; // 已在运行
        positionRunnable = () -> {
            if (isStopped || isPaused || positionRunnable == null) return;
            Listener cb = listener;
            if (cb != null) {
                long posMs   = getCurrentPositionMs();
                long totalMs = fullTotalDurationMs > 0 ? fullTotalDurationMs : getTotalDurationMs();
                int  charsDone = calculateCharsDone();
                cb.onPosition(posMs, totalMs, charsDone);
            }
            mainHandler.postDelayed(positionRunnable, 50);
        };
        mainHandler.postDelayed(positionRunnable, 50);
    }

    private void stopPositionBroadcast() {
        if (positionRunnable != null) {
            mainHandler.removeCallbacks(positionRunnable);
            positionRunnable = null;
        }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // MediaPlayer — 播放已合成的 WAV 文件，通过 PlaybackParams 实现变速不变调
    // ═══════════════════════════════════════════════════════════════════════

    /**
     * 用 MediaPlayer 播放指定临时文件（synthesizeToFile 的输出）。
     * 必须在 main thread 调用（MediaPlayer 回调默认投递到创建线程的 Looper）。
     *
     * ★ 复用策略：chunk 切换时 reset() 现有 MediaPlayer 而非 release()+new()，
     *   省去原生音频资源的释放与重新分配，显著缩短 chunk 间过渡时间。
     *
     * N+1 预生成流水线：播放开始后立即在 ttsHandler 提交 chunk+1 的合成任务。
     */
    @SuppressWarnings("NewApi")
    private void startMediaPlayer(File file, int gen) {
        if (speakGen != gen || isStopped || isPaused) {
            deleteTempFile(file);
            return;
        }
        if (!file.exists() || file.length() == 0) {
            // ★ 文件不存在或为空：可能是被取消的预合成残留，或 TTS 引擎写入空文件。
            //   计入合成失败：华为/鸿蒙引擎可能反复写入空文件导致无限重试循环。
            synthFailureCount++;
            if (synthFailureCount >= getMaxSynthFailures()) {
                // 连续空文件达到阈值 → 切换到 speak() 直接播放（从当前块继续，不跳块）
                android.util.Log.w("TTSFgSvc", "startMediaPlayer: repeated empty file triggered useSpeakDirect fallback");
                emitLog("empty file → useSpeakDirect fallback");
                switchToDirectSpeak(gen);
                return;
            }
            // 未达阈值：延迟重合成
            android.util.Log.w("TTSFgSvc", "startMediaPlayer: file missing/empty for chunk " + chunkIndex
                    + " (" + synthFailureCount + "/" + getMaxSynthFailures() + "), retrying synth");
            emitLog("MediaPlayer: file missing/empty, retry synth (" + synthFailureCount + "/" + getMaxSynthFailures() + ")");
            final int retryGen = gen;
            final int retryIdx = chunkIndex;
            synthForChunk = -1; // 允许 playChunkOnly / doSynthesizeChunk 重新合成
            ttsHandler.postDelayed(() -> {
                if (speakGen != retryGen || isStopped || isPaused) return;
                doSynthesizeChunk(retryIdx);
            }, 50);
            return;
        }

        // ★ 复用 MediaPlayer：reset() 回到 Idle 状态，避免 release()+new() 的原生资源开销
        MediaPlayer mp = mediaPlayer;
        if (mp != null) {
            try {
                mp.reset(); // Playing/Completed/Error → Idle，保留原生解码器和音频输出
            } catch (Exception e) {
                android.util.Log.w("TTSFgSvc", "MediaPlayer reset failed, creating new", e);
                try { mp.release(); } catch (Exception ignored) {}
                mp = null;
            }
        }
        boolean reused = (mp != null);
        if (mp == null) {
            mp = new MediaPlayer();
        }
        final MediaPlayer finalMp = mp;
        try {
            // ★ reset() 复用的 MediaPlayer 必须重新设置 AudioAttributes：
            //   reset() 会清空 AudioAttributes，旧实现只在新建时设置，
            //   导致 chunk 切换后音频短暂回落到默认 STREAM_MUSIC/USAGE_UNKNOWN，
            //   部分机型（MIUI 音量策略等）可能因此无声或音量异常。
            AudioAttributes attrs = new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build();
            finalMp.setAudioAttributes(attrs);
            finalMp.setDataSource(file.getAbsolutePath());
            long _beforePrep = System.currentTimeMillis();
            finalMp.prepare(); // 本地文件，同步 prepare() 快且安全
            long _prepMs = System.currentTimeMillis() - _beforePrep;
            // 缓存当前 chunk 的实际音频时长，供 calculateCharsDone() 精确插值
            // 比估算值（chunkLen/totalTextLength*fullTotalDurationMs）更准确，消除 TTS 语音疏密不均导致的漂移
            try { currentChunkActualDurationMs = finalMp.getDuration(); } catch (Exception e) { currentChunkActualDurationMs = 0; }

            // PlaybackParams：变速不变调（时间拉伸）；API 23+
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                PlaybackParams pp = new PlaybackParams();
                pp.setSpeed(Math.max(0.1f, playRate));
                pp.setPitch(1.0f); // 固定音调，不随速度变化
                finalMp.setPlaybackParams(pp);
            }

            final File capturedFile = file;
            final int watchChunk = chunkIndex;
            finalMp.setOnCompletionListener(completedMp -> {
                deleteTempFile(capturedFile);
                // 块序号/实例校验：复用 MediaPlayer 时丢弃旧块或重复的完成回调，避免多推进一块
                if (speakGen != gen || isStopped || isPaused) return;
                if (mediaPlayer != finalMp || chunkIndex != watchChunk) return;
                onChunkPlaybackComplete(gen);
            });
            finalMp.setOnErrorListener((errMp, what, extra) -> {
                android.util.Log.e("TTSFgSvc", "MediaPlayer error " + what + "/" + extra);
                deleteTempFile(capturedFile);
                if (speakGen != gen || isStopped || isPaused) return true;
                if (mediaPlayer != finalMp || chunkIndex != watchChunk) return true;
                // 播放层错误（文件损坏/解码失败）：切直读模式重读当前块，不跳过整块
                emitLog("MediaPlayer error " + what + "/" + extra + " → direct speak current chunk");
                switchToDirectSpeak(gen);
                return true;
            });

            mediaPlayer = finalMp;
            finalMp.start();
            {
                final int startToken = ++playToken;
                armMediaStallWatchdog(finalMp, gen, startToken);
            }

            android.util.Log.i("TTSFgSvc", "MediaPlayer: reused=" + reused
                    + ", prepareMs=" + _prepMs
                    + ", postPrepMs=" + (System.currentTimeMillis() - _beforePrep - _prepMs));
            emitLog("MediaPlayer: reused=" + reused + ", prepare=" + _prepMs + "ms");
            acquireWakeLock();
            updatePlaybackState(true);
            // 立即推送一次 chunk 起始位置，使 JS 高亮在 chunk 切换时即时更新，
            // 无需等待第一个定时器触发（尤其纲目短句场景下响应更及时）。
            Listener immediateCb = listener;
            if (immediateCb != null) {
                long posMs   = chunkStartPositionMs;
                long totalMs = fullTotalDurationMs > 0 ? fullTotalDurationMs : getTotalDurationMs();
                int  charsDone = calculateCharsDone();
                immediateCb.onPosition(posMs, totalMs, charsDone);
            }
            startPositionBroadcast();

            // N+1 预生成：播放期间提前合成下一 chunk，消除 chunk 间停顿
            final int prefetchIdx = chunkIndex + 1;
            ttsHandler.post(() -> {
                if (speakGen != gen || isStopped || isPaused) return;
                if (prefetchIdx < chunks.size() && synthForChunk != prefetchIdx) {
                    doSynthesizeChunk(prefetchIdx);
                }
            });

        } catch (Exception e) {
            android.util.Log.e("TTSFgSvc", "MediaPlayer start failed", e);
            try { finalMp.release(); } catch (Exception ignored) {}
            if (mediaPlayer == finalMp) mediaPlayer = null;
            deleteTempFile(file);
            // ★ MediaPlayer 启动失败（可能是合成文件损坏）：切直读模式重读当前块，不跳过
            emitLog("MediaPlayer start failed → direct speak current chunk");
            switchToDirectSpeak(gen);
        }
    }

    /**
     * 当前 chunk 播放完毕（由 OnCompletionListener / OnErrorListener 触发，main thread）。
     * 推进 chunkIndex，按预生成状态三路分发下一 chunk。
     * ★ 不在此处 releaseMediaPlayer()：MediaPlayer 由 startMediaPlayer() 复用（reset），
     *   避免 release+new 的原生资源开销，缩短 chunk 间过渡时间。
     */
    private void onChunkPlaybackComplete(int gen) {
        if (speakGen != gen || isStopped || isPaused) {
            deleteTempFile(nextTempFile);
            nextTempFile = null;
            return;
        }

        chunkIndex++;

        // 上报字符进度（播放完成后，位置精确）
        if (totalTextLength > 0) {
            int charsDone = 0;
            for (int i = 0; i < chunkIndex && i < chunks.size(); i++) charsDone += chunks.get(i).length();
            Listener cb = listener;
            if (cb != null) cb.onProgress(charsDone, totalTextLength);
        }

        if (chunkIndex >= chunks.size()) {
            deleteTempFile(nextTempFile);
            nextTempFile = null;
            notifyFinished();
            return;
        }

        // 更新 chunk 起始位置（用于进度跟踪）
        chunkStartPositionMs = calculateChunkStartPositionMs();

        // 三路分发：
        File prefetched = nextTempFile;
        nextTempFile = null;

        if (prefetched != null && prefetched.exists() && prefetched.length() > 0) {
            // ① 预生成文件已就绪 → 零间隙衔接播放
            startMediaPlayer(prefetched, gen);
        } else if (synthForChunk == chunkIndex) {
            // ② 预生成合成进行中（onDone 尚未触发）→ 等待 onDone 触发 startMediaPlayer
            deleteTempFile(prefetched); // 清理可能的空文件
            // onDone 会检测 chunkOfUid == chunkIndex 并调用 startMediaPlayer
        } else {
            // ③ 合成未启动（如刚从暂停恢复后首 chunk）→ 立即发起合成
            deleteTempFile(prefetched);
            ttsHandler.post(this::playChunkOnly);
        }
    }

    /**
     * MediaPlayer 停滞看门狗：启动/恢复后 MEDIA_START_TIMEOUT_MS 内位置仍 <= 0，
     * 说明音频未真正播放（合成文件异常/解码输出卡住）。直接回传错误，避免 JS 侧
     * 只能靠位置停滞判定拖到更晚才发现。
     */
    private void armMediaStallWatchdog(final MediaPlayer mp, final int gen, final int token) {
        final int watchChunk = chunkIndex;
        mainHandler.postDelayed(() -> {
            if (speakGen != gen || isStopped || isPaused) return;
            if (useSpeakDirect || playToken != token || mediaPlayer != mp) return;
            if (chunkIndex != watchChunk) return; // chunk 已推进（上一个 chunk 正常播完）
            long pos = -1;
            try { pos = mp.getCurrentPosition(); } catch (Exception ignored) {}
            if (pos > 0) return;
            android.util.Log.w("TTSFgSvc", "mediaWatchdog: pos stuck at " + pos
                    + " after " + MEDIA_START_TIMEOUT_MS + "ms (chunk=" + watchChunk + ")");
            emitLog("mediaWatchdog: pos stuck at " + pos + " → error");
            notifyError("合成语音无法播放（播放位置停滞），请更换系统 TTS 引擎后重试");
        }, MEDIA_START_TIMEOUT_MS);
    }

    /** 安全释放 MediaPlayer（忽略所有异常）。 */
    private void releaseMediaPlayer() {
        MediaPlayer mp = mediaPlayer;
        mediaPlayer = null;
        if (mp != null) {
            try {
                if (mp.isPlaying()) mp.stop();
                mp.reset();
                mp.release();
            } catch (Exception ignored) {}
        }
    }

    /** 删除 cacheDir 下所有 tts_g*.wav 残留临时文件（stop/destroy 时调用）。 */
    private void cleanTempFiles() {
        try {
            File cacheDir = getCacheDir();
            File[] files = cacheDir.listFiles(
                    (dir, name) -> name.startsWith("tts_g") && name.endsWith(".wav"));
            if (files != null) {
                for (File f : files) //noinspection ResultOfMethodCallIgnored
                    f.delete();
            }
        } catch (Exception ignored) {}
    }

    /**
     * 删除旧 generation 的临时文件，保留指定的 gen 文件（可能是预合成结果）。
     * 在 handleSpeak() 中替代 cleanTempFiles()，避免误删预合成 WAV。
     */
    private void cleanStaleTempFiles(int currentGen, int preGen) {
        try {
            File cacheDir = getCacheDir();
            File[] files = cacheDir.listFiles(
                    (dir, name) -> name.startsWith("tts_g") && name.endsWith(".wav"));
            if (files != null) {
                String keepPrefix1 = "tts_g" + currentGen + "_";
                String keepPrefix2 = "tts_g" + preGen + "_";
                for (File f : files) {
                    String name = f.getName();
                    if (!name.startsWith(keepPrefix1) && !name.startsWith(keepPrefix2)) {
                        //noinspection ResultOfMethodCallIgnored
                        f.delete();
                    }
                }
            }
        } catch (Exception ignored) {}
    }

    /** 删除单个临时文件（null 安全）。 */
    private static void deleteTempFile(File file) {
        if (file != null && file.exists()) {
            //noinspection ResultOfMethodCallIgnored
            file.delete();
        }
    }

    /** Extract generation from utteranceId: 合成 "g<gen>_c<chunk>" / 直读 "d<gen>_c<chunk>_a<attempt>" */
    private static int parseGen(String uid) {
        if (uid == null || uid.length() < 3) return -1;
        char prefix = uid.charAt(0);
        if (prefix != 'g' && prefix != 'd') return -1;
        int sep = uid.indexOf('_');
        if (sep < 0) return -1;
        try { return Integer.parseInt(uid.substring(1, sep)); }
        catch (NumberFormatException e) { return -1; }
    }

    /** Extract chunk index from utteranceId "g<gen>_c<chunk>" / "d<gen>_c<chunk>_a<n>" */
    private static int parseChunk(String uid) {
        if (uid == null) return -1;
        int ci = uid.indexOf("_c");
        if (ci < 0) return -1;
        String s = uid.substring(ci + 2);
        int end = 0;
        while (end < s.length() && Character.isDigit(s.charAt(end))) end++;
        if (end == 0) return -1;
        try { return Integer.parseInt(s.substring(0, end)); }
        catch (NumberFormatException e) { return -1; }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Notification
    // ═══════════════════════════════════════════════════════════════════════

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(
                    CHANNEL_ID, "朗读", NotificationManager.IMPORTANCE_LOW);
            ch.setDescription("文章朗读播放控制");
            ch.setSound(null, null); // silent
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) nm.createNotificationChannel(ch);
        }
    }

    private void updatePlaybackState(boolean playing) {
        if (mediaSession == null) return;
        int state = playing ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED;
        long posMs = getCurrentPositionMs();
        mediaSession.setPlaybackState(new PlaybackState.Builder()
            .setState(state, posMs, playing ? playRate : 0f)
            .setActions(PlaybackState.ACTION_PLAY_PAUSE |
                        PlaybackState.ACTION_PAUSE |
                        PlaybackState.ACTION_PLAY |
                        PlaybackState.ACTION_STOP)
            .build());
    }

    private void updateMediaMetadata() {
        if (mediaSession == null) return;
        // 优先使用 JS 传来的全文稿总时长；回退用切片估算
        long durationMs = fullTotalDurationMs > 0 ? fullTotalDurationMs : getTotalDurationMs();
        String displayTitle  = (playTitle  != null && !playTitle.isEmpty())  ? playTitle  : "晨读 · 朗读";
        String displayArtist = (playArtist != null && !playArtist.isEmpty()) ? playArtist : "";
        MediaMetadata.Builder meta = new MediaMetadata.Builder()
            .putString(MediaMetadata.METADATA_KEY_TITLE, displayTitle)
            .putLong(MediaMetadata.METADATA_KEY_DURATION, durationMs > 0 ? durationMs : -1);
        if (!displayArtist.isEmpty()) {
            meta.putString(MediaMetadata.METADATA_KEY_ARTIST, displayArtist);
        }
        if (appIconBitmap != null) {
            meta.putBitmap(MediaMetadata.METADATA_KEY_ART, appIconBitmap);
        }
        mediaSession.setMetadata(meta.build());
    }

    private long getCurrentPositionMs() {
        if (useSpeakDirect) {
            // speak() 模式：位置由墙钟时间推算（说话速率由 setSpeechRate 控制，
            // 总时长估算已按语速折算成墙钟时间，故 elapsed 不乘 playRate）。
            if (!directChunkStarted || directChunkStartWallMs <= 0) return chunkStartPositionMs;
            long elapsed = System.currentTimeMillis() - directChunkStartWallMs;
            if (elapsed < 0) elapsed = 0;
            int chunkLen = (chunkIndex < chunks.size()) ? chunks.get(chunkIndex).length() : 0;
            long totalMs = fullTotalDurationMs > 0 ? fullTotalDurationMs : getTotalDurationMs();
            long chunkDurMs = (totalTextLength > 0 && totalMs > 0)
                    ? (long)((double) chunkLen * totalMs / totalTextLength) : 0;
            long pos = chunkStartPositionMs + elapsed;
            if (chunkDurMs > 0) pos = Math.min(pos, chunkStartPositionMs + chunkDurMs);
            if (totalMs > 0) pos = Math.min(pos, totalMs);
            return pos;
        }
        if (mediaPlayer != null) {
            try {
                // MediaPlayer.getCurrentPosition() 返回音频内容位置（ms，以 1x 速率为基准）。
                // 我们合成于 1.0f，再用 PlaybackParams 加速，所以内容位置 / 倍率 = 墙钟时间。
                long audioPosMs = mediaPlayer.getCurrentPosition();
                long wallPosMs = (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M)
                        ? (long)(audioPosMs / Math.max(0.1f, playRate))
                        : audioPosMs; // API < 23 不支持 PlaybackParams，以 1x 播放
                return chunkStartPositionMs + wallPosMs;
            } catch (Exception ignored) {}
        }
        // 合成进行中（还没有 MediaPlayer）→ 返回 chunk 边界位置（静止）
        return chunkStartPositionMs;
    }

    private long getTotalDurationMs() {
        if (totalTextLength <= 0) return 0;
        return (long)(totalTextLength / (250.0f * Math.max(0.1f, playRate)) * 60 * 1000L);
    }

    private long calculateChunkStartPositionMs() {
        int cumChars = 0;
        for (int i = 0; i < chunkIndex && i < chunks.size(); i++) {
            cumChars += chunks.get(i).length();
        }
        // 必须与 startPositionBroadcast 报告给 JS 的 totalMs 使用同一基准：
        // totalMs = fullTotalDurationMs（JS 按原始全文估算的总时长）。
        // 若用 getTotalDurationMs()（按 safeText 长度），会比 fullTotalDurationMs 小，
        // 导致 posMs/totalMs 偏低，JS 暂停时保存的 _resumePercent 偏小，
        // 恢复时 Java targetChar 往前偏移，产生"往前跳好几分钟"的 bug。
        long totalMs = fullTotalDurationMs > 0 ? fullTotalDurationMs : getTotalDurationMs();
        if (totalTextLength <= 0 || totalMs <= 0) return sliceStartPositionMs;
        return sliceStartPositionMs + (long)((float) cumChars / totalTextLength * totalMs);
    }

    /**
     * 基于 MediaPlayer 实际播放位置，计算当前已完成的字符数。
     * 已完成 chunk 的字符 + 当前 chunk 内按播放进度插值的字符。
     * 由 startPositionBroadcast（每 50ms）调用，为 JS 高亮提供精确的实时字符进度。
     */
    private int calculateCharsDone() {
        if (totalTextLength <= 0) return 0;
        if (useSpeakDirect) {
            // speak 模式：没有 MediaPlayer，返回已完成 chunk 的累计字符数
            return Math.min(directSpeakCharsDone, totalTextLength);
        }
        int cumChars = 0;
        int ci = chunkIndex;
        for (int i = 0; i < ci && i < chunks.size(); i++) {
            cumChars += chunks.get(i).length();
        }
        if (mediaPlayer != null && ci >= 0 && ci < chunks.size()) {
            try {
                int chunkLen = chunks.get(ci).length();
                long audioPosMs = mediaPlayer.getCurrentPosition();
                // 优先使用 MediaPlayer 实际时长（消除 TTS 语音疏密不均导致的线性插值漂移），
                // 退而使用按字符比例估算的时长（currentChunkActualDurationMs 为 0 时的后备）
                long chunkDurationMs = currentChunkActualDurationMs > 0
                        ? currentChunkActualDurationMs
                        : (long)(chunkLen / (float) totalTextLength * fullTotalDurationMs);
                if (chunkDurationMs > 0) {
                    cumChars += (int)(audioPosMs / (float) chunkDurationMs * chunkLen);
                }
            } catch (Exception ignored) {}
        }
        return Math.min(cumChars, totalTextLength);
    }

    @SuppressWarnings("deprecation")
    private Notification buildNotification(boolean playing) {
        int piFlags = Build.VERSION.SDK_INT >= Build.VERSION_CODES.M
                ? PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT
                : PendingIntent.FLAG_UPDATE_CURRENT;

        // Tap → open app
        Intent openApp = new Intent(this, MainActivity.class);
        openApp.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent openPi = PendingIntent.getActivity(this, 0, openApp, piFlags);

        // Stop action
        Intent stopI = new Intent(this, TTSForegroundService.class).setAction(ACTION_STOP);
        PendingIntent stopPi = PendingIntent.getService(this, 1, stopI, piFlags);

        // Play / Pause toggle
        String toggleAction = playing ? ACTION_PAUSE : ACTION_RESUME;
        String toggleLabel  = playing ? "暂停"       : "继续";
        int    toggleIcon   = playing
                ? android.R.drawable.ic_media_pause
                : android.R.drawable.ic_media_play;
        Intent toggleI = new Intent(this, TTSForegroundService.class).setAction(toggleAction);
        PendingIntent togglePi = PendingIntent.getService(this, 2, toggleI, piFlags);

        // 使用框架原生 Notification.Builder，配合 Notification.MediaStyle。
        // 国产 ROM（MIUI/EMUI/ColorOS）会检查通知是否带 MediaStyle + 有效 MediaSession token，
        // 有则将 App 归类为媒体播放器，显著降低后台杀死概率。
        // Notification.Builder + Notification.MediaStyle 均为框架内置 API（API 21+），无需额外依赖。
        Notification.Builder builder;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            builder = new Notification.Builder(this, CHANNEL_ID);
        } else {
            // API < 26：旧构造函数（deprecated in O, still works for API 22-25）
            builder = new Notification.Builder(this);
            builder.setSound(null); // 关闭声音
        }

        String notifTitle = (playTitle != null && !playTitle.isEmpty()) ? playTitle : "晨读 · 朗读";
        builder.setContentTitle(notifTitle)
               .setContentText(playing ? "正在朗读..." : "已暂停")
               .setSmallIcon(R.mipmap.ic_launcher)
               .setContentIntent(openPi)
               .setOngoing(true);
        if (appIconBitmap != null) {
            builder.setLargeIcon(appIconBitmap);
        }
        // ★ MediaStyle 仅在实际播放或已暂停（曾播放过）时附加：
        //   - 避免锁屏/通知栏在 warmup/pre-synthesis 阶段显示无效的媒体控件
        //   - playing=true 时带 MediaSession token，国产 ROM 识别为媒体播放器
        //   - playing=false 但 !isStopped 表示用户暂停，保留控件供恢复
        if (playing || !isStopped) {
            Notification.MediaStyle style = new Notification.MediaStyle()
                    .setShowActionsInCompactView(0, 1);
            if (mediaSession != null) {
                style.setMediaSession(mediaSession.getSessionToken());
            }
            builder.setStyle(style);
            builder.addAction(toggleIcon, toggleLabel, togglePi)
                   .addAction(android.R.drawable.ic_delete, "停止", stopPi);
        }

        return builder.build();
    }

    private void updateNotification(boolean playing) {
        updatePlaybackState(playing);
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null) nm.notify(NOTIF_ID, buildNotification(playing));
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Audio Focus
    // ═══════════════════════════════════════════════════════════════════════

    private boolean requestAudioFocus() {
        audioManager = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
        if (audioManager == null) return true;

        audioFocusListener = change -> {
            if (change == AudioManager.AUDIOFOCUS_LOSS) {
                // 永久失焦（接电话、另一媒体 App 接管）→ 系统自动暂停
                // 不调 handlePause()（会把 pausedByUser 设为 true），改用专用方法
                handleFocusLossPause();
            } else if (change == AudioManager.AUDIOFOCUS_GAIN) {
                // 焦点归还 → 仅当是系统失焦导致的暂停才自动恢复；用户手动暂停不恢复
                if (isPaused && !pausedByUser) handleResume();
            }
            // AUDIOFOCUS_LOSS_TRANSIENT / AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK:
            // 临时失焦（通知音、切换 App 时系统 UI 音等），继续播放不暂停
        };

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            AudioAttributes attrs = new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build();
            audioFocusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                    .setAudioAttributes(attrs)
                    .setOnAudioFocusChangeListener(audioFocusListener)
                    .build();
            return audioManager.requestAudioFocus(audioFocusRequest)
                    == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
        } else {
            //noinspection deprecation
            return audioManager.requestAudioFocus(
                    audioFocusListener,
                    AudioManager.STREAM_MUSIC,
                    AudioManager.AUDIOFOCUS_GAIN
            ) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
        }
    }

    private void abandonAudioFocus() {
        if (audioManager == null) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && audioFocusRequest != null) {
            audioManager.abandonAudioFocusRequest(audioFocusRequest);
        } else if (audioFocusListener != null) {
            //noinspection deprecation
            audioManager.abandonAudioFocus(audioFocusListener);
        }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // WakeLock
    // ═══════════════════════════════════════════════════════════════════════

    private void acquireWakeLock() {
        if (wakeLock != null && !wakeLock.isHeld()) {
            wakeLock.acquire(2 * 60 * 60 * 1000L); // 2-hour safety ceiling
        }
    }

    private void releaseWakeLock() {
        if (wakeLock != null && wakeLock.isHeld()) {
            wakeLock.release();
        }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Completion
    // ═══════════════════════════════════════════════════════════════════════

    private void notifyFinished() {
        // 原生循环：直接在 Java 侧重置并重播，完全绕开 JS 往返，息屏后也不受影响
        if (loopEnabled && !isStopped) {
            chunkIndex           = 0;
            chunkStartPositionMs = 0;
            currentChunkActualDurationMs = 0;
            sliceStartPositionMs = 0;
            speakGen++;
            // 重置流水线状态（循环重头，上一轮的预生成文件不再有效）
            synthForChunk = -1;
            synthRetryIdx = -1;
            synthRetryCount = 0;
            directRetryIdx = -1;
            directRetryCount = 0;
            activeDirectUid = null;
            directSpeakCharsDone = 0;
            deleteTempFile(nextTempFile);
            nextTempFile = null;
            updateNotification(true);
            final int gen = speakGen;
            ttsHandler.postDelayed(() -> {
                if (speakGen != gen || isStopped || isPaused) return;
                playChunkOnly();
            }, 50);
            return;
        }
        finishPlayback();
        Listener cb = listener;
        if (cb != null) cb.onFinished();
    }

    private void notifyError(String msg) {
        finishPlayback();
        Listener cb = listener;
        if (cb != null) cb.onError(msg);
    }

    @SuppressWarnings("deprecation")
    private void finishPlayback() {
        stopPositionBroadcast();
        // 不在此处释放 WakeLock 和 AudioFocus：循环播放时 JS 会在 300ms 内发出新的
        // speak()，若提前放弃焦点，其他 App 可能抢占且不再归还，导致下一轮无声；
        // 提前释放 WakeLock 则省电 ROM 可能在宽限期内挂起 CPU。
        // handleStop() / onDestroy() 才真正释放两者。
        // 更新通知为暂停/结束状态（保持前台 Service，避免 OEM 在宽限期内杀进程）
        updateNotification(false);
        // 不立即销毁 Service：延迟 2 秒宽限期，允许循环播放直接复用现有 TTS 实例。
        // 若 2 秒内收到新的 speak()，cancelPendingStop() 会取消销毁并继续播放。
        // 若无新请求（非循环场景），2 秒后真正停止。
        schedulePendingStop();
    }

    /** 安排 2 秒后延迟销毁 Service（用于自然播放结束后的宽限期）。 */
    private void schedulePendingStop() {
        cancelPendingStop();
        _pendingStop = new Runnable() {
            @Override public void run() {
                _pendingStop = null;
                // 非循环场景：宽限期满，此时真正释放音频焦点和 WakeLock。
                releaseWakeLock();
                abandonAudioFocus();
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                    stopForeground(STOP_FOREGROUND_REMOVE);
                } else {
                    //noinspection deprecation
                    stopForeground(true);
                }
                stopSelf();
            }
        };
        mainHandler.postDelayed(_pendingStop, 2000);
    }

    /** 取消挂起的延迟停止（循环播放收到新 speak() 时调用）。 */
    private void cancelPendingStop() {
        if (_pendingStop != null) {
            mainHandler.removeCallbacks(_pendingStop);
            _pendingStop = null;
        }
    }

    // ═══════════════════════════════════════════════════════════════════════
    // Text splitting
    // ═══════════════════════════════════════════════════════════════════════

    private static List<String> splitText(String text, int maxLen) {
        List<String> result = new ArrayList<>();
        if (text == null || text.isEmpty()) return result;

        // Split on sentence-ending punctuation, keeping the delimiter at the end
        String[] segs = text.split("(?<=[。！？；…\n])");
        StringBuilder cur = new StringBuilder();
        for (String seg : segs) {
            if (cur.length() + seg.length() <= maxLen) {
                cur.append(seg);
            } else {
                if (cur.length() > 0) result.add(cur.toString());
                if (seg.length() > maxLen) {
                    // Force-cut oversized segment
                    for (int i = 0; i < seg.length(); i += maxLen) {
                        result.add(seg.substring(i, Math.min(i + maxLen, seg.length())));
                    }
                    cur = new StringBuilder();
                } else {
                    cur = new StringBuilder(seg);
                }
            }
        }
        if (cur.length() > 0) result.add(cur.toString());
        return result;
    }
}
