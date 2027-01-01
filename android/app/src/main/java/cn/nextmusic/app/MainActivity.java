package cn.nextmusic.app;

import android.os.Bundle;
import cn.nextmusic.app.media.NextMusicMediaPlugin;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(NextMusicMediaPlugin.class);
        super.onCreate(savedInstanceState);
    }

    @Override
    public void onTrimMemory(int level) {
        super.onTrimMemory(level);
        NextMusicMediaPlugin.emitMemoryTrim(level);
    }
}
