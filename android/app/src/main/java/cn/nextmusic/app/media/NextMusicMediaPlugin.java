package cn.nextmusic.app.media;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

/**
 * 渲染层（JS）与原生播放服务之间的桥接插件。
 *
 * <p>updateState 把播放状态写入 SessionStateStore 并驱动 PlaybackService 刷新前台通知；
 * 原生侧把通知按钮、MediaSession 回调与内存回收事件通过 mediaCommand / memoryTrim 事件回传。
 */
@CapacitorPlugin(
        name = "NextMusicMedia",
        permissions = { @Permission(strings = { "android.permission.POST_NOTIFICATIONS" }, alias = "notifications") })
public class NextMusicMediaPlugin extends Plugin {

    private static final Handler MAIN_HANDLER = new Handler(Looper.getMainLooper());
    private static volatile NextMusicMediaPlugin activePlugin;

    @Override
    public void load() {
        activePlugin = this;
    }

    @Override
    protected void handleOnDestroy() {
        if (activePlugin == this) {
            activePlugin = null;
        }
        super.handleOnDestroy();
    }

    @PluginMethod
    public void updateState(PluginCall call) {
        if (call == null) {
            return;
        }
        SessionStateStore.Data data = new SessionStateStore.Data();
        data.songId = readLong(call, "songId", 0L);
        data.title = safe(call.getString("title", ""));
        data.artist = safe(call.getString("artist", ""));
        data.album = safe(call.getString("album", ""));
        data.artworkUrl = safe(call.getString("artworkUrl", ""));
        data.durationMs = readLong(call, "durationMs", 0L);
        data.positionMs = readLong(call, "positionMs", 0L);
        data.playing = readBoolean(call, "playing");
        data.loading = readBoolean(call, "loading");
        data.canPrev = readBoolean(call, "canPrev");
        data.canNext = readBoolean(call, "canNext");
        SessionStateStore.set(data);

        Context context = getContext();
        if (data.songId > 0) {
            PlaybackService.requestUpdate(context);
        } else {
            PlaybackService.requestStop(context);
        }
        call.resolve();
    }

    @PluginMethod
    public void stopSession(PluginCall call) {
        SessionStateStore.clear();
        PlaybackService.requestStop(getContext());
        if (call != null) {
            call.resolve();
        }
    }

    @PluginMethod
    public void requestNotificationPermission(PluginCall call) {
        if (call == null) {
            return;
        }
        if (Build.VERSION.SDK_INT < 33 || hasNotificationPermission()) {
            call.resolve(grantedResult(true));
            return;
        }
        requestPermissionForAlias("notifications", call, "onNotificationPermissionResult");
    }

    @PermissionCallback
    private void onNotificationPermissionResult(PluginCall call) {
        boolean granted = false;
        try {
            granted = Build.VERSION.SDK_INT < 33 || hasNotificationPermission();
        } catch (Exception ignored) {
            granted = false;
        }
        if (call != null) {
            call.resolve(grantedResult(granted));
        }
    }

    @PluginMethod
    public void openBatteryOptimizationSettings(PluginCall call) {
        boolean opened = false;
        try {
            startSettingsActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
            opened = true;
        } catch (Exception first) {
            try {
                Intent detail = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
                detail.setData(Uri.fromParts("package", getContext().getPackageName(), null));
                startSettingsActivity(detail);
                opened = true;
            } catch (Exception second) {
                opened = false;
            }
        }
        if (call != null) {
            JSObject result = new JSObject();
            result.put("opened", opened);
            call.resolve(result);
        }
    }

    /** 通知按钮 / MediaSession 回调命令：主线程派发到 JS 监听者。 */
    public static void emitMediaCommand(final String command, final Long positionMs) {
        if (command == null) {
            return;
        }
        MAIN_HANDLER.post(() -> {
            NextMusicMediaPlugin plugin = activePlugin;
            if (plugin == null) {
                return;
            }
            JSObject data = new JSObject();
            data.put("command", command);
            if (positionMs != null) {
                data.put("positionMs", positionMs.longValue());
            }
            try {
                plugin.notifyListeners("mediaCommand", data);
            } catch (Exception ignored) {
                // 无监听者或桥已销毁时忽略
            }
        });
    }

    /** Activity.onTrimMemory 回调：主线程派发到 JS 监听者。 */
    public static void emitMemoryTrim(final int level) {
        MAIN_HANDLER.post(() -> {
            NextMusicMediaPlugin plugin = activePlugin;
            if (plugin == null) {
                return;
            }
            JSObject data = new JSObject();
            data.put("level", level);
            try {
                plugin.notifyListeners("memoryTrim", data);
            } catch (Exception ignored) {
                // 无监听者或桥已销毁时忽略
            }
        });
    }

    private boolean hasNotificationPermission() {
        try {
            Context context = getContext();
            return context != null
                    && context.checkSelfPermission("android.permission.POST_NOTIFICATIONS")
                            == PackageManager.PERMISSION_GRANTED;
        } catch (Exception e) {
            return false;
        }
    }

    private void startSettingsActivity(Intent intent) {
        Activity activity = getActivity();
        if (activity == null) {
            throw new IllegalStateException("Activity 不可用");
        }
        activity.startActivity(intent);
    }

    private static JSObject grantedResult(boolean granted) {
        JSObject result = new JSObject();
        result.put("granted", granted);
        return result;
    }

    private static String safe(String value) {
        return value == null ? "" : value;
    }

    private static boolean readBoolean(PluginCall call, String key) {
        try {
            return Boolean.TRUE.equals(call.getBoolean(key, false));
        } catch (Exception e) {
            return false;
        }
    }

    /**
     * Capacitor 的桥接 JSON 解析会把小整数放进 Integer，而 PluginCall.getLong 只接受 Long，
     * 因此统一从 getData() 的 Number 读取再转换。
     */
    private static long readLong(PluginCall call, String key, long fallback) {
        try {
            JSObject data = call.getData();
            if (data != null) {
                Object value = data.opt(key);
                if (value instanceof Number) {
                    return ((Number) value).longValue();
                }
            }
        } catch (Exception ignored) {
            // 回退到默认值
        }
        return fallback;
    }
}
