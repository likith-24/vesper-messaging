package local.messenger.service;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import javax.imageio.IIOImage;
import javax.imageio.ImageIO;
import javax.imageio.ImageWriteParam;
import javax.imageio.stream.MemoryCacheImageInputStream;
import javax.imageio.stream.MemoryCacheImageOutputStream;
import org.springframework.http.HttpStatus;
import org.springframework.web.server.ResponseStatusException;

final class PostPhoto {
    static final int MAX_BYTES = 1024 * 1024;

    record Encoded(byte[] bytes, int width, int height) {}

    private PostPhoto() {}

    static Encoded sanitize(byte[] bytes) {
        return sanitize(bytes,1920,1080,MAX_BYTES);
    }

    static Encoded sanitize(byte[] bytes, int longEdge, int shortEdge, int maxBytes) {
        if (bytes.length > maxBytes) throw invalid();
        try (var input = new MemoryCacheImageInputStream(new ByteArrayInputStream(bytes))) {
            var readers = ImageIO.getImageReaders(input);
            if (!readers.hasNext()) throw invalid();
            var reader = readers.next();
            try {
                if (!"JPEG".equals(reader.getFormatName())) throw invalid();
                reader.setInput(input, true, true);
                int width = reader.getWidth(0), height = reader.getHeight(0);
                if (Math.max(width, height) > longEdge || Math.min(width, height) > shortEdge) throw invalid();
                var image = reader.read(0);
                var writer = ImageIO.getImageWritersByFormatName("JPEG").next();
                try {
                    for (float quality : new float[] {.78f, .58f}) {
                        var buffer = new ByteArrayOutputStream();
                        try (var output = new MemoryCacheImageOutputStream(buffer)) {
                            writer.setOutput(output);
                            var parameters = writer.getDefaultWriteParam();
                            parameters.setCompressionMode(ImageWriteParam.MODE_EXPLICIT);
                            parameters.setCompressionQuality(quality);
                            writer.write(null, new IIOImage(image, null, null), parameters);
                        }
                        if (buffer.size() <= maxBytes) return new Encoded(buffer.toByteArray(), width, height);
                    }
                    throw invalid();
                } finally {
                    writer.dispose();
                    image.flush();
                }
            } finally {
                reader.dispose();
            }
        } catch (IOException | IllegalArgumentException error) {
            throw invalid();
        }
    }

    private static ResponseStatusException invalid() {
        return new ResponseStatusException(HttpStatus.UNPROCESSABLE_ENTITY, "Choose an optimized JPEG up to 1920 × 1080 and 1 MiB");
    }
}
