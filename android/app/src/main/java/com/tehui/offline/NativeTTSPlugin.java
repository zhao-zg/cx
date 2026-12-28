package com.tehui.offline;

import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;
import android.speech.tts.TextToSpeech;
import java.util.Locale;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * NativeTTSPlugin — Capacitor plugin bridge for TTSForegroundService.
 *
 * JS API:
 *   NativeTTS.speak({ text, lang?, rate? })  → Promise (resolves when speech ends)
 *   NativeTTS.stop()                         → Promise<void>
 *   NativeTTS.pause()                        → Promise<void>
 *   NativeTTS.resume()                       → Promise<void>
 */
@CapacitorPlugin(name = "NativeTTS")
public class NativeTTSPlugin extends Plugin {

    // Keep alive the pending speak() call until service finishes
    private PluginCall activeCall = null;

    // ★ 静态实例引用：TTSForegroundService 通过此引用发送 ttsStateChanged 事件到 JS
    private static NativeTTSPlugin staticInstance = null;

    /** 获取静态实例，供 TTSForegroundService 发送事件 */
    public static NativeTTSPlugin getStaticInstance() {
        return staticInstance;
    }

    @Override
    public void load() {
        super.load();
        staticInstance = this;
    }

    @Override
    protected void handleOnDestroy() {
        super.handleOnDestroy();
        if (staticInstance == this) staticInstance = null;
    }

    /** 供外部类（TTSForegroundService）发送事件到 JS，避免直接调用 protected notifyListeners */
    public void emitEvent(String eventName, JSObject data) {
        notifyListeners(eventName, data);
    }

    // ── speak ─────────────────────────────────────────────────────────────

    @PluginMethod(returnType = PluginMethod.RETURN_PROMISE)
    public void speak(PluginCall call) {
        String text       = call.getString("text", "");
        String lang       = call.getString("lang", "zh-CN");
        float  rate       = call.getFloat("rate", 1.0f);
        String title      = call.getString("title", "");
        String artist     = call.getString("artist", "");
        float  startSecs  = call.getFloat("startSecs", 0f);
        float  totalSecs  = call.getFloat("totalSecs", 0f);
        boolean loop      = Boolean.TRUE.equals(call.getBoolean("loop", false));

        if (text == null || text.trim().isEmpty()) {
            call.reject("文本为空");
            return;
        }

        // Cancel any in-flight speak() and clear the service's old callback
        cancelActiveCall("cancelled");

        // Keep Capacitor from releasing this call before TTS finishes
        call.setKeepAlive(true);
        activeCall = call;
        saveCall(call);

        // Register service → plugin callback
        TTSForegroundService.listener = new TTSForegroundService.Listener() {
            @Override
            public void onFinished() {
                resolveActiveCall("finished");
            }

            @Override
            public void onError(String message) {
                rejectActiveCall(message);
            }

            @Override
            public void onProgress(int charsDone, int totalChars) {
                try {
                    JSObject data = new JSObject();
                    data.put("done", charsDone);
                    data.put("total", totalChars);
                    notifyListeners("ttsProgress", data);
                } catch (Exception ignored) {}
            }

            @Override
            public void onPosition(long posMs, long totalMs, int charsDone) {
                try {
                    JSObject data = new JSObject();
                    data.put("posMs",   posMs);
                    data.put("totalMs", totalMs);
                    data.put("done",    charsDone);
                    notifyListeners("ttsPosition", data);
                } catch (Exception ignored) {}
            }

            @Override
            public void onLog(String msg) {
                try {
                    JSObject data = new JSObject();
                    data.put("msg", msg);
                    notifyListeners("ttsLog", data);
                } catch (Exception ignored) {}
            }
        };

        // Start the Foreground Service
        Intent intent = new Intent(getContext(), TTSForegroundService.class);
        intent.setAction(TTSForegroundService.ACTION_SPEAK);
        intent.putExtra("text",       text);
        intent.putExtra("lang",       lang);
        intent.putExtra("rate",       rate);
        intent.putExtra("title",      title);
        intent.putExtra("artist",     artist);
        intent.putExtra("startSecs",  startSecs);
        intent.putExtra("totalSecs",  totalSecs);
        intent.putExtra("loop",       loop);

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                getContext().startForegroundService(intent);
            } else {
                getContext().startService(intent);
            }
        } catch (Throwable t) {
            // ★ 后台竞态兑底：服务已销毁且进程退后台时，Android 12+ 的
            //   startForegroundService 抛 ForegroundServiceStartNotAllowedException，
            //   不能让异常冒到 Capacitor 反射层（崩溃）；reject 活跃 call，
            //   JS 侧超时/失败逻辑会自动降级 Web Speech。
            //   服务运行中（前台通知活着）不受此限，正常后台朗读不受影响。
            android.util.Log.w("NativeTTS", "speak start service error: " + t);
            rejectActiveCall("后台无法启动朗读服务: " + t.getClass().getSimpleName());
        }
    }

    // ── stop ──────────────────────────────────────────────────────────────

    @PluginMethod
    public void stop(PluginCall call) {
        cancelActiveCall("stopped");
        // ★ 不立即置 null listener：旧 listener 的 onFinished 可能被
        //    handleStop 触发，但 resolveActiveCall 会 null-check activeCall，
        //    双调 resolve 安全（Capacitor 忽略已 resolved 的 call）。
        //    preSynthesize 随后会覆盖此 listener，handleStop 不依赖它。
        // ★ 设置 onServiceStopped 回调：handleStop 完成引擎清理后，
        //    会通知 JS "ttsStopped" 事件，JS 收到后再安全启动 preSynthesize。
        TTSForegroundService.onServiceStopped = () -> {
            JSObject data = new JSObject();
            notifyListeners("ttsStopped", data);
        };
        if (!sendServiceAction(TTSForegroundService.ACTION_STOP)) {
            // 服务未运行（含朗读已自然结束、进程退后台无法 startService 的场景）：
            // 无东西可停，同步补发 ttsStopped，解除 JS 的 _waitStopDone 等待。
            try {
                if (TTSForegroundService.onServiceStopped != null) {
                    TTSForegroundService.onServiceStopped.run();
                }
            } catch (Throwable ignored) {}
        }
        call.resolve();
    }

    // ── pause ─────────────────────────────────────────────────────────────

    @PluginMethod
    public void pause(PluginCall call) {
        sendServiceAction(TTSForegroundService.ACTION_PAUSE);
        call.resolve();
    }

    // ── resume ────────────────────────────────────────────────────────────

    @PluginMethod
    public void resume(PluginCall call) {
        sendServiceAction(TTSForegroundService.ACTION_RESUME);
        call.resolve();
    }

    // ── warmup ────────────────────────────────────────────────────────────
    // 页面加载时提前启动 Service 并初始化 TTS 引擎，使后续 preSynthesize/play 零延迟。

    @PluginMethod
    public void warmup(PluginCall call) {
        call.resolve(); // fire-and-forget
        Intent intent = new Intent(getContext(), TTSForegroundService.class);
        intent.setAction(TTSForegroundService.ACTION_WARMUP);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                getContext().startForegroundService(intent);
            } else {
                getContext().startService(intent);
            }
        } catch (Throwable t) {
            // app 在后台时 Android 12+ 禁止启动 service（ForegroundServiceStartNotAllowed
            // Exception），不能让它冒到 Capacitor 反射层（崩溃）；warmup 失败无害，
            // 首次播放时走正常初始化路径。
            android.util.Log.w("NativeTTS", "warmup start service error: " + t);
        }
    }

    // ── preSynthesize ─────────────────────────────────────────────────────
    // 页面加载时预合成首 chunk 的 WAV 文件，加速用户点击播放时的响应。
    // 不播放音频，不保持 PluginCall（fire-and-forget）。

    @PluginMethod
    public void preSynthesize(PluginCall call) {
        String text   = call.getString("text", "");
        String lang   = call.getString("lang", "zh-CN");
        float  rate   = call.getFloat("rate", 1.0f);
        String title  = call.getString("title", "");
        String artist = call.getString("artist", "");

        call.resolve(); // 立即返回，不等待合成完成

        if (text == null || text.trim().isEmpty()) return;

        // 设置诊断 listener：使 handlePreSpeak 的 emitLog 能转发到 JS 控制台。
        // speak() 调用时会覆盖此 listener，不影响正常流程。
        TTSForegroundService.listener = new TTSForegroundService.Listener() {
            @Override public void onFinished() {}
            @Override public void onError(String message) {}
            @Override public void onProgress(int charsDone, int totalChars) {}
            @Override public void onLog(String msg) {
                try {
                    JSObject data = new JSObject();
                    data.put("msg", msg);
                    notifyListeners("ttsLog", data);
                } catch (Exception ignored) {}
            }
        };

        Intent intent = new Intent(getContext(), TTSForegroundService.class);
        intent.setAction(TTSForegroundService.ACTION_PRE_SPEAK);
        intent.putExtra("text",   text);
        intent.putExtra("lang",   lang);
        intent.putExtra("rate",   rate);
        intent.putExtra("title",  title);
        intent.putExtra("artist", artist);

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                getContext().startForegroundService(intent);
            } else {
                getContext().startService(intent);
            }
        } catch (Throwable t) {
            // app 在后台时 startForegroundService 抛 ForegroundServiceStartNotAllowedException
            // （Android 12+），不能让它冒到 Capacitor 反射层（崩溃）；预合成失败无害，
            // 用户点击播放时走正常合成路径。
            android.util.Log.w("NativeTTS", "preSynthesize start service error: " + t);
        }
    }

    // ── setRate ───────────────────────────────────────────────────────────
    // 仅更新 TTS 引擎倍率，不中断/重启播放。避免 stop()+speak() 竞态。

    @PluginMethod
    public void setRate(PluginCall call) {
        float rate = call.getFloat("rate", 1.0f);
        Intent intent = new Intent(getContext(), TTSForegroundService.class);
        intent.setAction(TTSForegroundService.ACTION_SET_RATE);
        intent.putExtra("rate", rate);
        try {
            getContext().startService(intent);
        } catch (Throwable t) {
            // app 在后台时 startService 抛 BackgroundServiceStartNotAllowedException
            // （Android 12+），不能让它冒到 Capacitor 反射层（崩溃）；切后台后
            // 调语速的场景罕见，失败无害。
            android.util.Log.w("NativeTTS", "setRate start service error: " + t);
        }
        call.resolve();
    }
    // ── 电池优化 ────────────────────────────────────────────────────────────────────────
    // 是否已免除电池优化（已加入北采白名单）

    @PluginMethod
    public void isBatteryOptimizationIgnored(PluginCall call) {
        boolean ignored = true; // Android M 以下默认不受限
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            PowerManager pm = (PowerManager) getContext().getSystemService(Context.POWER_SERVICE);
            if (pm != null) {
                ignored = pm.isIgnoringBatteryOptimizations(getContext().getPackageName());
            }
        }
        JSObject result = new JSObject();
        result.put("ignored", ignored);
        call.resolve(result);
    }

    /**
     * 弹出系统电池优化排除对话框。
     * 当前已在白名单中则什么都不做。
     * 需要 AndroidManifest.xml 中声明 REQUEST_IGNORE_BATTERY_OPTIMIZATIONS 权限。
     */
    @PluginMethod
    public void requestIgnoreBatteryOptimization(PluginCall call) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            PowerManager pm = (PowerManager) getContext().getSystemService(Context.POWER_SERVICE);
            if (pm != null && !pm.isIgnoringBatteryOptimizations(getContext().getPackageName())) {
                try {
                    Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
                    intent.setData(Uri.parse("package:" + getContext().getPackageName()));
                    getActivity().startActivity(intent);
                } catch (Exception e) {
                    // 部分 ROM 不支持该 Intent，回退到应用详情页，引导用户手动设置
                    try {
                        Intent fallbackIntent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
                        fallbackIntent.setData(Uri.parse("package:" + getContext().getPackageName()));
                        getActivity().startActivity(fallbackIntent);
                    } catch (Exception ignored2) {}
                }
            }
        }
        call.resolve();
    }
    // ── checkEngine ──────────────────────────────────────────────────────
    // 检查 TTS 引擎是否可用，返回引擎状态和设备信息。
    // JS 端可用于诊断华为/鸿蒙设备兼容性问题。

    @PluginMethod
    public void checkEngine(PluginCall call) {
        JSObject result = new JSObject();

        // 设备信息
        result.put("manufacturer", Build.MANUFACTURER);
        result.put("brand",        Build.BRAND);
        result.put("model",        Build.MODEL);
        result.put("sdkVersion",   Build.VERSION.SDK_INT);
        result.put("isHarmony",    TTSForegroundService.isHarmonyDevice());

        // TTS 引擎状态
        boolean ttsReady = TTSForegroundService.sStaticTtsReady;
        result.put("ttsReady", ttsReady);

        TextToSpeech tts = TTSForegroundService.sStaticTts;
        if (tts == null) tts = TTSForegroundService.getServiceTts();

        // 引擎名（默认引擎）
        String engineName = "";
        try {
            if (tts != null) {
                engineName = tts.getDefaultEngine();
                if (engineName == null) engineName = "";
            }
        } catch (Exception ignored) {}

        // 中文（zh-CN）语音包可用性：荣耀/华为系统常见出厂缺中文语音数据包，
        // 此时 TTS 引擎初始化可能成功但合成无声。isLanguageAvailable 是权威探测。
        boolean zhAvailable = false;
        try {
            if (tts != null) {
                int zhAv = tts.isLanguageAvailable(Locale.SIMPLIFIED_CHINESE);
                zhAvailable = zhAv == TextToSpeech.LANG_COUNTRY_AVAILABLE
                        || zhAv == TextToSpeech.LANG_AVAILABLE
                        || zhAv == TextToSpeech.LANG_COUNTRY_VAR_AVAILABLE;
            }
        } catch (Exception ignored) {}

        result.put("engineName",  engineName);
        result.put("zhAvailable", zhAvailable);
        // 已安装的 TTS 引擎列表（getEngines 枚举）。
        // 用途：区分「容器内无任何引擎」（engines 为空，需引导下载引擎 APK）
        // 与「有引擎但缺中文语音包」（engines 非空 + zhAvailable=false，引导下语音包）。
        // 鸿蒙 NEXT 卓易通容器常见 engines=[]，此时系统 TTS 设置页也是空的。
        JSArray engines = new JSArray();
        try {
            if (tts != null && tts.getEngines() != null) {
                for (TextToSpeech.EngineInfo info : tts.getEngines()) {
                    JSObject e = new JSObject();
                    e.put("name", info.name != null ? info.name : "");
                    e.put("label", info.label != null ? info.label : "");
                    engines.put(e);
                }
            }
        } catch (Exception ignored) {}
        result.put("engines", engines);
        // TTS 引擎内部标签（zh-CN → 华为/Honor 常见 com.huawei... / com.iflytek...）
        try {
            String langTag = (tts != null) ? tts.getVoice() != null ? tts.getVoice().getLocale().toLanguageTag() : "" : "";
            result.put("engineInfo", langTag);
        } catch (Exception ignored) { result.put("engineInfo", ""); }

        // 媒体音量（STREAM_MUSIC）：音量为 0 时 MediaPlayer/TTS 输出无声，用户侧最常见误区。
        // 供诊断页展示，帮助区分「引擎无声」与「设备媒体音量为 0」。
        try {
            android.media.AudioManager am = (android.media.AudioManager) getContext().getSystemService(Context.AUDIO_SERVICE);
            if (am != null) {
                result.put("mediaVolume", am.getStreamVolume(android.media.AudioManager.STREAM_MUSIC)
                        + "/" + am.getStreamMaxVolume(android.media.AudioManager.STREAM_MUSIC));
            }
        } catch (Exception ignored) {}

        // 当前降级状态（Java 侧）：是否已切到 speak() 直读模式
        // （静态保留最近一次结果：超时 stop 后 Service 已销毁也能正确上报，避免误显示「直读模式 否」）
        result.put("isSpeakDirect", TTSForegroundService.isSpeakDirectMode());
        // 直读模式是否真正收到过引擎 onStart（false = 引擎接受 speak() 但未开始朗读，即假成功）
        result.put("directStarted", TTSForegroundService.isDirectSpeakStarted());
        // 鸿蒙设备合成失败上限（1=鸿蒙更快降级）
        result.put("harmonyInfo", TTSForegroundService.getHarmonyInfo());

        call.resolve(result);
    }

    // ── openTtsSettings ──────────────────────────────────────────────────
    // 打开系统 TTS 设置页（用户语音安装包 / 试听 / 切换引擎）。
    // 优先用系统标准的「文字转语音」设置页（Settings.ACTION_TTS_SETTINGS），
    // 任何 ROM 都有该入口；次选引擎语音包安装页（ACTION_INSTALL_TTS_DATA，
    // 仅当系统已装 TTS 引擎时才可能被响应）；最后回退到应用详情页。

    @PluginMethod
    public void openTtsSettings(PluginCall call) {
        try {
            // 1) 系统 TTS 设置页：最通用，能看引擎列表/下载语音包
            // Settings.ACTION_TTS_SETTINGS 是 @hide 隐藏 API，公开 SDK 编译不可见；
            // 其实际字符串值为 "android.settings.TTS_SETTINGS"，此处用字符串字面量以通过编译。
            Intent systemTts = new Intent("android.settings.TTS_SETTINGS");
            systemTts.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            try {
                getActivity().startActivity(systemTts);
                call.resolve();
                return;
            } catch (Exception ignored) {}

            // 2) 默认引擎的语音包安装页：部分 ROM 无对应 Activity
            try {
                Intent installData = new Intent(TextToSpeech.Engine.ACTION_INSTALL_TTS_DATA);
                installData.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getActivity().startActivity(installData);
                call.resolve();
                return;
            } catch (Exception ignored) {}

            // 3) 兜底：跳 App 自身详情页（引导用户手动到系统设置）
            Intent details = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
            details.setData(Uri.parse("package:" + getContext().getPackageName()));
            details.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getActivity().startActivity(details);
            call.resolve();
        } catch (Exception e) {
            call.reject("无法打开 TTS 设置: " + e.getMessage());
        }
    }

    // ── openEngineDownload ───────────────────────────────────────────────
    // 引导用户下载 TTS 引擎（默认讯飞语记官方下载页）。
    // 用途：纯血鸿蒙（HarmonyOS NEXT）卓易通/出境易安卓容器内 engines=[] 场景——
    // 容器无任何 Android TTS 引擎时，系统 TTS 设置页为空、朗读完全无声，
    // 需引导用户安装引擎 APK 后回到系统 TTS 设置切换首选引擎。
    // 不代发 APK（避免重新分发授权问题），只跳官方下载页。
    // JS 侧（theme-toggle.js）已有 catch 回退到 window.open，此处 reject 时走兜底。

    @PluginMethod
    public void openEngineDownload(PluginCall call) {
        String url = call.getString("url", "https://www.iflyrec.com/html/yujifluency.html");
        if (url == null || url.isEmpty()) url = "https://www.iflyrec.com/html/yujifluency.html";
        try {
            Intent view = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            view.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getActivity().startActivity(view);
            call.resolve();
        } catch (Exception e) {
            // 容器/ROM 无浏览器可响应该 Intent 时 reject，JS 端 window.open 兜底
            call.reject("无法打开下载页: " + e.getMessage());
        }
    }

    // ── Helpers ───────────────────────────────────────────────────────────

    /**
     * 发送无数据控制指令（STOP/PAUSE/RESUME）到 TTS 服务。
     *
     * 旧实现 startService()：app 退后台后 Android 12+ 直接抛
     * BackgroundServiceStartNotAllowedException 且未被捕获，从 Capacitor
     * 反射调用层冒出导致整个应用崩溃（崩溃栈：Bridge.callPluginMethod →
     * InvocationTargetException → BackgroundServiceStartNotAllowedException）。
     *
     * 新实现：优先直调运行中的 Service 实例（post 到主线程，与通知栏
     * MediaSession 回调同一线程模型）；服务未运行时指令本身是空操作，直接跳过，
     * 不再尝试 startService（旧代码服务未运行时会白白启动一个空服务，
     * 后台时更是崩溃源）。
     *
     * @return true=已分发给运行中的实例；false=服务未运行，未执行任何操作
     */
    private boolean sendServiceAction(String action) {
        try {
            return TTSForegroundService.dispatchFromPlugin(action);
        } catch (Throwable t) {
            // 兜底：任何异常都不能从 @PluginMethod 冒出到 Capacitor 反射层（会崩 app）
            android.util.Log.w("NativeTTS", "sendServiceAction(" + action + ") error: " + t);
            return false;
        }
    }

    private void cancelActiveCall(String status) {
        PluginCall c = activeCall;
        activeCall = null;
        if (c != null) {
            try {
                c.resolve(new JSObject().put("status", status));
                c.setKeepAlive(false);
                getBridge().releaseCall(c);
            } catch (Exception ignored) {}
        }
    }

    private void resolveActiveCall(String status) {
        TTSForegroundService.listener = null;
        PluginCall c = activeCall;
        activeCall = null;
        if (c != null) {
            try {
                c.resolve(new JSObject().put("status", status));
                c.setKeepAlive(false);
                getBridge().releaseCall(c);
            } catch (Exception ignored) {}
        }
    }

    private void rejectActiveCall(String message) {
        TTSForegroundService.listener = null;
        PluginCall c = activeCall;
        activeCall = null;
        if (c != null) {
            try {
                c.reject(message);
                c.setKeepAlive(false);
                getBridge().releaseCall(c);
            } catch (Exception ignored) {}
        }
    }
}
