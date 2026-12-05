use tokio::sync::Mutex;

pub async fn increment(counter: &Mutex<i64>, input: &str) -> i64 {
    let mut guard = counter.lock();
    let parsed: i64 = input.parse().unwrap();
    *guard += parsed;
    *guard
}
