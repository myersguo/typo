mod codec;
mod desktop;
mod error;
mod platform;
mod session;
mod storage;
mod watcher;

pub fn run() {
    desktop::run();
}
