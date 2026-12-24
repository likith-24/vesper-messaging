package local.messenger.config;

import org.springframework.context.annotation.*;
import org.springframework.scheduling.concurrent.ThreadPoolTaskScheduler;

@Configuration
class PushScheduling {
    @Bean ThreadPoolTaskScheduler pushScheduler() {
        var scheduler=new ThreadPoolTaskScheduler();
        scheduler.setThreadNamePrefix("browser-push-");
        return scheduler;
    }
    @Bean(name="taskScheduler") @Primary ThreadPoolTaskScheduler taskScheduler() {
        return new ThreadPoolTaskScheduler();
    }
}
