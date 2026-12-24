import { memo, useEffect, useRef } from 'react'

export default memo(function Space({active, paused}: {active: boolean; paused: boolean}) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const syncCanvas = useRef<() => void>(undefined)
  const frozen = useRef(paused)
  useEffect(() => { frozen.current = paused; syncCanvas.current?.() }, [paused])
  useEffect(() => {
    if (!active) return
    const element = canvas.current!
    const context = element.getContext('2d')
    if (!context) return
    const motion = matchMedia('(prefers-reduced-motion: reduce)')
    const colors = ['#f5f4ff', '#bdccff', '#c7a8ff', '#8cbfff', '#e6d9ff']
    const stars = Array.from({length: 165}, (_, index) => ({
      x: Math.random() * 1.5 - .75, y: Math.random() * 1.5 - .75, phase: Math.random() * Math.PI * 2,
      size: Math.random() * 1.1 + .35, color: colors[index % colors.length],
      depth: Math.random(), speed: .013 + (index % 5) * .003,
    }))
    let frame = 0
    let width = 0
    let height = 0
    let lastDraw: number | undefined
    let time = 0
    function draw() {
      if (!context) return
      context.clearRect(0, 0, width, height)
      for (const star of stars) {
        const z = .26 + (1 - ((star.depth + time * star.speed) % 1)) * .9
        const x = width * (.5 + star.x / z)
        const y = height * (.46 + star.y / z)
        if (x < 0 || x > width || y < 0 || y > height) continue
        context.fillStyle = star.color
        context.globalAlpha = (.57 + Math.sin(time * 1.4 + star.phase) * .24) * Math.min(1, (1.16 - z) * 4)
        const radius = star.size * (.8 + (1.16 - z) * .7)
        if (radius > 1.35) {
          context.beginPath()
          context.moveTo(x, y - radius * 3)
          context.lineTo(x + radius * .5, y - radius * .5)
          context.lineTo(x + radius * 2, y)
          context.lineTo(x + radius * .5, y + radius * .5)
          context.lineTo(x, y + radius * 3)
          context.lineTo(x - radius * .5, y + radius * .5)
          context.lineTo(x - radius * 2, y)
          context.lineTo(x - radius * .5, y - radius * .5)
          context.fill()
        } else context.fillRect(x, y, radius, radius)
      }
      const meteor = (time + 12) % 19
      if (!motion.matches && meteor < .65) {
        context.globalAlpha = Math.sin(meteor / .65 * Math.PI) * .65
        context.strokeStyle = '#dfd6ff'
        const x = width * (.69 - meteor / 3)
        const y = height * (.13 + meteor / 5)
        context.beginPath()
        context.moveTo(x, y)
        context.lineTo(x + 45, y - 20)
        context.stroke()
      }
      context.globalAlpha = 1
    }
    function render(now: number) {
      if (document.hidden || frozen.current || motion.matches) return
      if (lastDraw === undefined || now - lastDraw >= 32) {
        if (lastDraw !== undefined) time += Math.min(now - lastDraw, 64) / 1000
        lastDraw = now
        draw()
      }
      frame = requestAnimationFrame(render)
    }
    function sync() {
      cancelAnimationFrame(frame)
      lastDraw = undefined
      if (document.hidden || frozen.current) return
      if (motion.matches) draw()
      else frame = requestAnimationFrame(render)
    }
    function resize() {
      if (!context) return
      width = Math.max(1, innerWidth)
      height = Math.max(1, innerHeight)
      // Cap both pixel ratio and total backing pixels on large displays.
      const ratio = Math.min(.85, Math.sqrt(950_000 / (width * height)))
      element.width = width * ratio
      element.height = height * ratio
      context.setTransform(ratio, 0, 0, ratio, 0, 0)
      sync()
    }
    syncCanvas.current = sync
    resize()
    window.addEventListener('resize', resize)
    document.addEventListener('visibilitychange', sync)
    motion.addEventListener('change', sync)
    return () => {
      syncCanvas.current = undefined
      cancelAnimationFrame(frame)
      window.removeEventListener('resize', resize)
      document.removeEventListener('visibilitychange', sync)
      motion.removeEventListener('change', sync)
    }
  }, [active])
  return <canvas ref={canvas} id="space-canvas" aria-hidden="true"/>
})
